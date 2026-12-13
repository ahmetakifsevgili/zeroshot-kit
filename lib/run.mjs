import { once } from 'node:events';
import { mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { workerPolicy, zeroshotEnv } from './config.mjs';
import { readyPaygLanes, secretRedactor } from './connections.mjs';
import { patchSoftwareChange } from './graph.mjs';
import { captureProgram, spawnProgram } from './process.mjs';
import { readHistory } from './history.mjs';
import { estimateRunCost } from './pricing.mjs';
import { parseQuota, readQuota, sampleQuota } from './quota.mjs';
import { classifyRisk, rankLanes, selectLanes } from './route.mjs';
import { buildRuntime } from './runtime.mjs';
import { resolveTestCommand, testGateArgs } from './test-gate.mjs';

const gateProgram = ['node', fileURLToPath(new URL('../bin/zs-test-gate.mjs', import.meta.url))];

export function runOptions(values) {
  const delivery = values.delivery ?? 'none';
  const { worktree = false, detach = false, 'worktree-base': worktreeBase, 'no-pr-feedback': noPrFeedback = false } = values;
  if (!['none', 'push', 'pull_request'].includes(delivery)) throw new Error('--delivery none, push veya pull_request olmalı');
  if (detach && !worktree) throw new Error('--detach için --worktree gerekli');
  if (worktreeBase !== undefined && (!worktree || !['local', 'remote'].includes(worktreeBase))) {
    throw new Error('--worktree-base local veya remote olmalı ve --worktree ile kullanılmalı');
  }
  if (noPrFeedback && delivery !== 'pull_request') throw new Error('--no-pr-feedback için --delivery pull_request gerekli');
  if (values['quota-file'] && !values['dry-run']) throw new Error('--quota-file yalnız --dry-run ile kullanılabilir');
  return { delivery, worktree, worktreeBase, noPrFeedback, detach, dryRun: values['dry-run'] ?? false };
}

export async function validateTask(task) {
  const { title, input, cwd } = task;
  if (typeof title !== 'string' || !title.trim() || typeof input !== 'string' || !input.trim() ||
      typeof cwd !== 'string' || !cwd.trim() ||
      !(await stat(cwd)).isDirectory() || !(await stat(input)).isFile()) {
    throw new Error('title boş olmamalı, cwd bir klasör ve input bir dosya olmalı');
  }
  testGateArgs(task);
  classifyRisk(task);
}

export async function createRunDir(now, prefix = '', root = resolve('runs')) {
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  await mkdir(root, { recursive: true });
  for (let index = 0; ; index++) {
    const path = join(root, `${prefix}${stamp}${index ? `-${index}` : ''}`);
    try {
      await mkdir(path);
      return path;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

export function writeRunJson(path, value, redact) {
  return writeFile(path, `${redact(JSON.stringify(value, null, 2))}\n`, { flag: 'wx' });
}

export async function replaceRunJson(path, value, redact) {
  const temporaryPath = `${path}.tmp`;
  await writeRunJson(temporaryPath, value, redact);
  await rename(temporaryPath, path);
}

async function collectQuota(config, { file, redact, measure, clock }) {
  const observedAt = clock().toISOString();
  const quota = file
    ? await readFile(resolve(file), 'utf8').then(parseQuota)
    : await measure({ quotaCmd: config.quotaCmd, timeoutMs: config.quotaTimeoutMs }).catch((error) => {
      console.error(redact(`Kota ölçümü başarısız: ${error.message}`));
      return parseQuota('');
    });
  return { quota, observedAt, collectedAt: clock().toISOString() };
}

export async function prepareRouting(config, values, {
  capture = captureProgram, env = zeroshotEnv(config), measure = readQuota,
  clock = () => new Date(), runsRoot = resolve('runs'),
} = {}) {
  const policy = workerPolicy(config, values['worker-policy']);
  const redact = secretRedactor(env, config.lanes);
  const [snapshot, readyPayg, history] = await Promise.all([
    collectQuota(config, { file: values['quota-file'], redact, measure, clock }),
    readyPaygLanes(config.lanes, { env, zeroshotCmd: config.zeroshotCmd, capture }),
    readHistory(runsRoot),
  ]);
  return { env, redact, ...snapshot, now: clock(), readyPayg, history, policy, clock, measure };
}

function rankTask(config, task, routing) {
  return rankLanes({
    lanes: config.lanes, thresholds: config.thresholds, quota: routing.quota,
    collectedAt: routing.collectedAt, observedAt: routing.observedAt, now: routing.clock(),
    readyPayg: routing.readyPayg, history: routing.history, risk: classifyRisk(task),
  });
}

export function selectTaskLanes(config, task, routing, fullWorkerLanes) {
  return selectLanes(rankTask(config, task, routing), {
    workerPolicy: routing.policy, reviewerPolicy: config.reviewerPolicy, fullWorkerLanes,
  });
}

function deliveryEvidence(receipt, output) {
  const branch = receipt?.headBranch ?? output?.headBranch;
  const pullRequestUrl = receipt?.links?.url ?? output?.links?.url;
  return {
    ...(typeof branch === 'string' && branch ? { branch } : {}),
    ...(typeof pullRequestUrl === 'string' && pullRequestUrl ? { pullRequestUrl } : {}),
  };
}

async function followRun(program, args, { env, logPath, redact, detach, spawn = spawnProgram }) {
  const log = await open(logPath, 'wx');
  let terminalResult = null;
  let tokenUsage = null;
  let deliveryReceipt;
  let runId;
  let detachedOutput = '';
  let child;
  const workerExecutions = new Set();
  const observe = (line) => {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (!event || typeof event !== 'object') return;
    for (const snapshot of [event, event.data, event.run, event.status, event.data?.status, event.run?.status]) {
      if (!snapshot || typeof snapshot !== 'object') continue;
      if (typeof snapshot.runId === 'string' && snapshot.runId) runId ??= snapshot.runId;
      if (snapshot.terminalResult != null) terminalResult = snapshot.terminalResult;
      if (snapshot.tokenUsage != null) tokenUsage = snapshot.tokenUsage;
      if (snapshot.metadata?.tokenUsage != null) tokenUsage = snapshot.metadata.tokenUsage;
      if (snapshot.metadata?.deliveryReceipt != null) deliveryReceipt = snapshot.metadata.deliveryReceipt;
      if (Array.isArray(snapshot.activeExecutions)) {
        for (const execution of snapshot.activeExecutions) {
          if (execution?.node === 'worker' && typeof execution.execution === 'string') {
            workerExecutions.add(execution.execution);
          }
        }
      }
    }
    if ([event.event, event.type, event.kind].includes('terminalResult')) {
      terminalResult = event.terminalResult ?? event.result ?? event.data ?? terminalResult;
    }
  };
  try {
    child = spawn(program, args, { env, stdio: ['inherit', 'pipe', 'pipe'] });
    const closed = once(child, 'close');
    const stdout = async () => {
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      for await (const line of lines) {
        const record = `${redact(line)}\n`;
        await log.writeFile(record);
        if (!process.stdout.write(record)) await once(process.stdout, 'drain');
        if (detach) detachedOutput += record;
        else observe(record);
      }
    };
    const stderr = async () => {
      const lines = createInterface({ input: child.stderr, crlfDelay: Infinity });
      for await (const line of lines) {
        if (!process.stderr.write(`${redact(line)}\n`)) await once(process.stderr, 'drain');
      }
    };
    const [[code, signal]] = await Promise.all([closed, stdout(), stderr()]);
    if (detach) {
      observe(detachedOutput);
      if (!runId) for (const line of detachedOutput.split('\n')) observe(line);
    }
    return {
      exitCode: code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1),
      terminalResult,
      tokenUsage: terminalResult?.tokenUsage ?? tokenUsage,
      ...(terminalResult?.status === 'succeeded' && workerExecutions.size
        ? { firstPass: workerExecutions.size === 1 } : {}),
      ...(runId ? { runId } : {}),
      ...deliveryEvidence(deliveryReceipt, terminalResult?.output),
    };
  } catch (error) {
    child?.stdout.destroy();
    child?.stderr.destroy();
    throw error;
  } finally {
    await log.close();
  }
}

export async function runTask(config, task, options, routing, selection, {
  capture = captureProgram, spawn = spawnProgram, runsRoot = resolve('runs'), fetchPrices = fetch,
} = {}) {
  const { env, redact, quota, now } = routing;
  const { delivery, worktree, worktreeBase, noPrFeedback, detach, dryRun } = options;
  const gateArgs = testGateArgs(task);
  const gateCommand = [...gateProgram, ...gateArgs];
  const testCommandSource = gateArgs.length ? 'cli' : await resolveTestCommand(task.cwd)
    // The gate still reports repository configuration errors in the verifier envelope.
    .then(({ source }) => source, () => 'none');
  const template = await capture(config.zeroshotCmd, ['template', 'show', 'software-change', '--delivery', delivery, '--json'], { env });
  const graph = patchSoftwareChange(JSON.parse(template), { gateCommand, delivery });
  const runtime = buildRuntime(selection, { gateCommand, postmortem: config.postmortem, delivery, noPrFeedback });
  const runDir = await createRunDir(now, '', runsRoot);
  const paths = { graph: join(runDir, 'graph.json'), runtime: join(runDir, 'runtime.json'), decision: join(runDir, 'decision.json') };
  const decision = {
    collectedAt: routing.collectedAt ?? now.toISOString(), quota, selection, delivery, testCommandSource,
    risk: classifyRisk(task), ...(detach ? { detached: true } : {}),
  };
  await Promise.all([
    writeRunJson(paths.graph, graph, redact),
    writeRunJson(paths.runtime, runtime, redact),
    writeRunJson(paths.decision, decision, redact),
  ]);
  console.error(redact(`${selection.reason}\n${runDir}`));
  if (dryRun) return { exitCode: 0, runDir };

  const args = ['run', '--title', task.title, '--graph', paths.graph,
    '--runtime-config', paths.runtime, '--input', task.input, '--cwd', task.cwd];
  if (worktree) args.push('--worktree');
  if (worktreeBase) args.push('--worktree-base', worktreeBase);
  if (detach) args.push('--detach');
  if (routing.collectedAt !== undefined) {
    const ranked = rankTask(config, task, routing);
    if (!ranked.workers.available.includes(selection.worker) || !ranked.reviewers.available.includes(selection.acceptance)) {
      const unavailable = selectLanes(ranked, { workerPolicy: routing.policy, reviewerPolicy: config.reviewerPolicy });
      const reason = `Seçilen şerit koşu başlangıcında uygun değil.\n${[
        ...ranked.workers.reasons, ...ranked.reviewers.reasons,
      ].join('\n')}`;
      const blocked = { exitCode: 3, blocked: true, reason, ...(unavailable.next ? { next: unavailable.next } : {}) };
      await replaceRunJson(paths.decision, { ...decision, ...blocked }, redact);
      return { ...blocked, runDir };
    }
  }
  let result = await followRun(config.zeroshotCmd, args, { env, logPath: join(runDir, 'run.jsonl'), redact, detach, spawn });
  if (!detach && routing.collectedAt !== undefined) {
    const after = await collectQuota(config, { redact, measure: routing.measure, clock: routing.clock });
    const { worker, acceptance } = selection;
    const quotaDelta = { measuredAt: after.collectedAt, scope: 'shared-provider-window' };
    if (worker.quotaRow !== acceptance.quotaRow) {
      if (worker.quotaRow) quotaDelta.worker = sampleQuota(routing, after, worker.quotaRow);
      if (acceptance.quotaRow) quotaDelta.reviewer = sampleQuota(routing, after, acceptance.quotaRow);
    }
    result = { ...result, quotaDelta };
  }
  if (delivery !== 'none' && !detach && result.runId) {
    try {
      const report = JSON.parse(await capture(config.zeroshotCmd, ['status', result.runId], { env, timeout: 15_000 }));
      const status = report.status ?? report;
      const receipt = report.metadata?.deliveryReceipt ?? status.metadata?.deliveryReceipt;
      result = { ...result, ...deliveryEvidence(receipt, status.terminalResult?.output) };
    } catch (error) {
      console.error(redact(`Teslim sonucu okunamadı: ${error.message}`));
    }
  }
  if (detach && result.exitCode === 0 && !result.runId) {
    result = { ...result, exitCode: 1, submissionUnknown: true };
    console.error('Zeroshot kabul makbuzunda runId yok. Yeniden göndermeden önce Zeroshot durumunu kontrol et.');
  }
  result = { ...result, ...await estimateRunCost(selection, result.tokenUsage, runsRoot, {
    fetchPrices, postmortem: config.postmortem,
  }) };
  await replaceRunJson(paths.decision, { ...decision, ...result }, redact);
  return { ...result, runDir };
}
