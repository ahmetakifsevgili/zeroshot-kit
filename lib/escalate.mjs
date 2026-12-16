import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyRisk } from './route.mjs';
import { learningFromEscalation, recordLearningCandidate } from './learn.mjs';
import { shouldConvene } from './council.mjs';
import { autoConveneTrigger, defaultCouncilRunner } from './council-auto.mjs';

const risks = ['small', 'normal', 'critical'];
const councilScript = fileURLToPath(new URL('../bin/zs-council.mjs', import.meta.url));
// Under the node test runner the real brain is never written, even if a test forgets to inject a recorder.
const defaultRecorder = process.execArgv.includes('--test')
  ? async () => ({ recorded: false, reason: 'test çalıştırıcısı' })
  : recordLearningCandidate;

export function escalationLearningSession(task, result, runDir) {
  return task.task_id || task.teamTaskId || result.teamTaskId || `esc-${basename(runDir)}`;
}

/** Run a foreground task, optionally retrying failures at stronger risk tiers. */
export async function runWithEscalation({
  config, task, options, routing, escalation = config.escalate === true,
  runTaskFn, selectFn, refreshFn, log = console.error, learningRecorder = defaultRecorder,
  councilRunner = defaultCouncilRunner,
}) {
  const attempts = [];
  const excludedWorkers = new Set();
  const useCheapDefault = escalation && task.risk === undefined;
  let currentTask = useCheapDefault ? { ...task, risk: 'small' } : task;
  if (useCheapDefault) log('Risk verilmedi; yükseltme açık olduğu için small ile başlanıyor.');
  const initialRisk = classifyRisk(currentTask);
  currentTask = { ...currentTask, risk: initialRisk };
  let selection = selectFn(config, currentTask, routing, excludedWorkers);
  if (selection.blocked) {
    return { ...selection, exitCode: 3 };
  }

  let result;
  let risk = initialRisk;
  while (true) {
    result = await runTaskFn(config, currentTask, options, routing, selection, { fullWorkerLanes: excludedWorkers });
    attempts.push({ risk, workerLane: result.workerLane ?? selection.worker?.id, runDir: result.runDir, exitCode: result.exitCode });

    const nextRisk = risks[risks.indexOf(risk) + 1];
    const mayEscalate = escalation && !options.dryRun && !options.detach && !result.blocked &&
      result.exitCode === 1 && nextRisk;
    if (!mayEscalate) break;

    excludedWorkers.add(result.workerLane ?? selection.worker?.id);
    currentTask = { ...task, risk: nextRisk };
    risk = classifyRisk(currentTask);
    await refreshFn(config, routing, { force: true });
    selection = selectFn(config, currentTask, routing, excludedWorkers);
    if (selection.blocked) {
      log(selection.reason);
      break;
    }
    log(`Yükseltme: ${attempts.at(-1).risk} -> ${risk}, yeni yazar ${selection.worker.id}`);
  }

  const firstRunDir = attempts[0]?.runDir;
  if (firstRunDir) {
    const record = { attempts, final: { exitCode: result.exitCode, runDir: result.runDir } };
    const failedAttempts = attempts.filter((attempt) => attempt.exitCode === 1).length;
    if (result.exitCode === 1 && shouldConvene({ repeatedFailures: failedAttempts })) {
      const quote = (value) => JSON.stringify(String(value ?? ''));
      const configPath = config.configPath ?? config.path;
      const configArg = configPath ? ` --config ${quote(configPath)}` : '';
      const question = `"${task.title ?? 'Görev'}" görevi ${failedAttempts} denemede başarısız oldu; nasıl çözülebilir?`;
      const command = `cd ${quote(task.cwd)} && node ${quote(councilScript)}${configArg} --question ${quote(question)} --explicit`;
      record.councilRecommended = true;
      record.councilCommand = command;
      log(`Arka arkaya ${failedAttempts} başarısız deneme; konsey önerildi: ${command}`);
    }
    const trigger = autoConveneTrigger({ config, options, task, attempts, result });
    if (trigger) {
      log(`Otomatik konsey tetiklendi (${trigger.reason}): ${trigger.detail}`);
      const councilDir = join(firstRunDir, 'council');
      let councilOutcome;
      try {
        councilOutcome = await councilRunner({ config, task, trigger, attempts, result, councilDir });
      } catch (error) {
        councilOutcome = { status: 'error', reason: error?.message || String(error) };
      }
      const councilRecord = {
        ...(councilOutcome && typeof councilOutcome === 'object'
          ? councilOutcome
          : { status: 'error', reason: 'geçersiz konsey yanıtı' }),
        trigger: trigger.reason,
      };
      if (councilRecord.status === 'skipped') {
        const skipReason = councilRecord.reason || 'bilinmeyen neden';
        councilRecord.reason = skipReason;
        log(`Konsey atlandı: ${skipReason}`);
      }
      record.council = councilRecord;
    }
    await mkdir(firstRunDir, { recursive: true });
    const source = join(firstRunDir, 'escalation.json');
    await writeFile(source, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    if (record.council && result?.runDir) {
      const decisionPath = join(result.runDir, 'decision.json');
      try {
        const decision = JSON.parse((await readFile(decisionPath, 'utf8')).replace(/^\uFEFF/, ''));
        const decisionCouncil = {
          status: record.council.status,
          trigger: record.council.trigger,
          councilDir: record.council.councilDir ?? join(firstRunDir, 'council'),
          ...(record.council.synthesisPath ? { synthesisPath: record.council.synthesisPath } : {}),
          ...(record.council.reason ? { reason: record.council.reason } : {}),
        };
        await writeFile(decisionPath, `${JSON.stringify({ ...decision, council: decisionCouncil }, null, 2)}\n`, 'utf8');
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          log(`Karar kaydına konsey bilgisi yazılamadı: ${error?.message || 'bilinmeyen hata'}`);
        }
      }
    }
    const candidate = learningFromEscalation(record, { title: task.title, project: task.cwd });
    if (candidate) {
      try {
        // The brain accepts only sources inside the vault, so the run record path goes into the text.
        const outcome = await learningRecorder({ ...candidate, text: `${candidate.text} Kayıt: ${source}`, source: '', recordPath: source,
          session: escalationLearningSession(task, result, firstRunDir) });
        if (!outcome?.recorded) log(`Öğrenme adayı kaydedilemedi: ${outcome?.reason || 'bilinmeyen hata'}`);
      } catch (error) { log(`Öğrenme adayı kaydedilemedi: ${error?.message || 'bilinmeyen hata'}`); }
    }
    if (record.council?.status === 'completed') {
      const title = String(task?.title ?? 'başlıksız görev').replace(/\s+/g, ' ').trim() || 'başlıksız görev';
      const triggerName = record.council.trigger;
      const decisionText = record.council.decision || 'karar özeti yok';
      const synthesisPath = record.council.synthesisPath || join(record.council.councilDir ?? join(firstRunDir, 'council'), 'synthesis.md');
      const scope = typeof task?.cwd === 'string' && task.cwd.trim()
        ? basename(task.cwd.replace(/[\\/]+$/, ''))
        : 'global';
      try {
        const outcome = await learningRecorder({
          text: `Konsey kararı (${title}, tetik: ${triggerName}): ${decisionText} Kayıt: ${synthesisPath}`,
          source: '',
          scope,
          recordPath: synthesisPath,
          session: escalationLearningSession(task, result, firstRunDir),
        });
        if (!outcome?.recorded) log(`Konsey kararı beyne kaydedilemedi: ${outcome?.reason || 'bilinmeyen hata'}`);
      } catch (error) {
        log(`Konsey kararı beyne kaydedilemedi: ${error?.message || 'bilinmeyen hata'}`);
      }
    }
  }
  return result;
}
