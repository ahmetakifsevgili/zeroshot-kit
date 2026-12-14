import { readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAcceptance } from './accept.mjs';
import { zeroshotEnv } from './config.mjs';
import { secretRedactor } from './connections.mjs';
import { appendEvent, extractTokens, isValidTaskId, newTaskId, resolveLedgerEnv, RISKS, truncate } from './ledger.mjs';
import { createRunDir, writeRunJson } from './run.mjs';

export const defaultGoldenFixturesDir = fileURLToPath(new URL('../fixtures/golden', import.meta.url));
export const defaultGoldenManifestPath = join(defaultGoldenFixturesDir, 'manifest.json');
export const defaultGoldenTitle = 'golden set';

const SAFE_ID_RE = /^[a-zA-Z0-9._-]+$/;

export class GoldenUsageError extends Error {}

function formatThrown(error) {
  if (error !== null && typeof error === 'object') {
    const name = typeof error.name === 'string' && error.name
      ? error.name
      : error.constructor?.name ?? 'Object';
    if (typeof error.message === 'string') return `${name}: ${error.message}`;
    return name;
  }
  return String(error);
}

async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

function normalizeIds(rawIds) {
  if (rawIds === undefined || rawIds === null) return undefined;
  const parts = Array.isArray(rawIds)
    ? rawIds.flatMap((item) => String(item).split(','))
    : String(rawIds).split(',');
  const cleaned = parts.map((part) => part.trim()).filter(Boolean);
  if (cleaned.length === 0) {
    throw new GoldenUsageError('--ids en az bir görev kimliği içermeli');
  }
  return cleaned;
}

function parseRepeat(rawRepeat) {
  if (rawRepeat === undefined || rawRepeat === null) return 3;
  const text = String(rawRepeat).trim();
  if (!/^\d+$/.test(text)) {
    throw new GoldenUsageError('--repeat 1 veya daha büyük bir tam sayı olmalı');
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new GoldenUsageError('--repeat 1 veya daha büyük bir tam sayı olmalı');
  }
  return value;
}

function parseRisk(rawRisk) {
  if (rawRisk === undefined || rawRisk === null) return undefined;
  const risk = String(rawRisk).trim();
  if (!RISKS.has(risk)) {
    throw new GoldenUsageError(`--risk small, normal veya critical olmalı (verilen: ${rawRisk})`);
  }
  return risk;
}

function parseThreshold(rawThreshold) {
  if (rawThreshold === undefined || rawThreshold === null) return null;
  if (typeof rawThreshold !== 'number' || !Number.isFinite(rawThreshold) || rawThreshold < 0 || rawThreshold > 1) {
    throw new GoldenUsageError('Manifest threshold 0 ile 1 arasında sonlu bir sayı olmalı');
  }
  return rawThreshold;
}

export function goldenOptions(values = {}) {
  const ids = normalizeIds(values.ids);
  const repeat = parseRepeat(values.repeat);
  const risk = parseRisk(values.risk);
  const dryRun = Boolean(values['dry-run']);
  const keep = Boolean(values.keep);
  const quotaFile = values['quota-file'];
  const workerPolicy = values['worker-policy'];
  if (quotaFile && !dryRun) {
    throw new GoldenUsageError('--quota-file yalnız --dry-run ile kullanılabilir');
  }
  return { ids, repeat, risk, dryRun, keep, quotaFile, workerPolicy };
}

export async function loadGoldenManifest(manifestPath = defaultGoldenManifestPath) {
  let raw;
  try {
    raw = await readFile(manifestPath, 'utf8');
  } catch (error) {
    throw new GoldenUsageError(`Altın görev manifest dosyası okunamadı (${manifestPath}): ${error.message}`, { cause: error });
  }

  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new GoldenUsageError(`Altın görev manifest JSON ayrıştırılamadı: ${error.message}`, { cause: error });
  }

  let rawTasks;
  let threshold = null;
  if (Array.isArray(parsed)) {
    rawTasks = parsed;
  } else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.tasks)) {
    rawTasks = parsed.tasks;
    threshold = parseThreshold(parsed.threshold);
  } else {
    throw new GoldenUsageError('Altın görev manifesti bir dizi veya { tasks: [...] } nesnesi olmalı');
  }

  if (rawTasks.length === 0) {
    throw new GoldenUsageError('Altın görev manifesti boş olamaz');
  }

  const seen = new Set();
  const tasks = [];
  for (const item of rawTasks) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new GoldenUsageError('Manifest görev öğesi geçersiz');
    }
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || id === '.' || id === '..' || !SAFE_ID_RE.test(id)) {
      throw new GoldenUsageError(`Geçersiz görev kimliği: ${String(item.id)}`);
    }
    if (seen.has(id)) {
      throw new GoldenUsageError(`Yinelenen görev kimliği: ${id}`);
    }
    seen.add(id);

    const title = typeof item.title === 'string' ? item.title.trim() : '';
    if (!title) {
      throw new GoldenUsageError(`Görev başlığı boş olamaz: ${id}`);
    }
    if (typeof item.critical !== 'boolean') {
      throw new GoldenUsageError(`Görev critical alanı boolean olmalı: ${id}`);
    }
    const risk = item.risk === undefined ? 'small' : parseRisk(item.risk);
    tasks.push({ id, title, critical: item.critical, risk });
  }

  return { tasks, threshold };
}

export function selectGoldenTasks(tasks, ids) {
  if (ids === undefined || ids === null) {
    if (tasks.length === 0) {
      throw new GoldenUsageError('Seçilecek altın görev bulunamadı');
    }
    return [...tasks];
  }
  const requested = normalizeIds(ids);
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const selected = [];
  const added = new Set();
  const unknown = [];
  for (const id of requested) {
    const found = byId.get(id);
    if (!found) {
      unknown.push(id);
    } else if (!added.has(id)) {
      added.add(id);
      selected.push(found);
    }
  }
  if (unknown.length > 0) {
    throw new GoldenUsageError(`Bilinmeyen altın görev kimliği: ${unknown.join(', ')}`);
  }
  if (selected.length === 0) {
    throw new GoldenUsageError('Seçilecek altın görev bulunamadı');
  }
  return selected;
}

export function computeGoldenVerdict({ taskResults = [], threshold = null, dryRun = false } = {}) {
  const criticalTasks = taskResults.filter((task) => task.critical);
  const criticalPassed = criticalTasks.filter((task) => task.passK).length;
  const criticalPassKRate = criticalTasks.length > 0
    ? Number((criticalPassed / criticalTasks.length).toFixed(4))
    : 1;
  const allCriticalPassed = criticalTasks.every((task) => task.passK);

  const overallPassed = taskResults.filter((task) => task.passK).length;
  const overallPassKRate = taskResults.length > 0
    ? Number((overallPassed / taskResults.length).toFixed(4))
    : 0;

  if (dryRun) {
    const allDryRunOk = taskResults.length > 0
      && taskResults.every((task) => task.attempts > 0 && task.passes === task.attempts);
    return {
      verdict: allDryRunOk ? 'dry-run' : 'fail',
      exitCode: allDryRunOk ? 0 : 1,
      allCriticalPassed: allDryRunOk,
      criticalPassKRate,
      overallPassKRate,
      threshold,
      thresholdMet: allDryRunOk,
    };
  }

  const thresholdMet = threshold === null || threshold === undefined
    ? true
    : overallPassKRate >= threshold;
  const passed = taskResults.length > 0 && allCriticalPassed && thresholdMet;

  return {
    verdict: passed ? 'pass' : 'fail',
    exitCode: passed ? 0 : 1,
    allCriticalPassed,
    criticalPassKRate,
    overallPassKRate,
    threshold: threshold ?? null,
    thresholdMet,
  };
}

function stripEnvKey(env, keyName) {
  const copy = { ...(env ?? {}) };
  if (process.platform === 'win32') {
    const upper = keyName.toUpperCase();
    for (const key of Object.keys(copy)) {
      if (key.toUpperCase() === upper) delete copy[key];
    }
  } else {
    delete copy[keyName];
  }
  return copy;
}

function sumTokens(items) {
  let input = 0;
  let output = 0;
  let hasAny = false;
  for (const item of items) {
    const extracted = extractTokens(item);
    if (extracted) {
      input += extracted.input;
      output += extracted.output;
      hasAny = true;
    }
  }
  return hasAny ? { input, output } : null;
}

function formatTokensCell(tokens) {
  if (!tokens) return '-';
  return `${tokens.input}/${tokens.output}`;
}

export function formatGoldenReportMarkdown(report) {
  const verdictLabel = {
    pass: 'GEÇTİ (pass)',
    fail: 'KALDI (fail)',
    'dry-run': 'KURU KOŞU (dry-run)',
  }[report.verdict] ?? report.verdict;

  const thresholdLabel = report.threshold === null || report.threshold === undefined
    ? 'kritik=1.0 (diğerleri raporlanır)'
    : `kritik=1.0, genel>=${report.threshold}`;

  const lines = [
    '# Altın Görev Seti Raporu',
    '',
    `- **Sonuç:** ${verdictLabel}`,
    `- **Tarih (UTC):** ${report.timestamp}`,
    `- **Tekrar (k):** ${report.repeat}`,
    `- **Toplam süre:** ${report.durationSeconds} sn`,
    `- **Kritik pass^k oranı:** ${report.criticalPassKRate}`,
    `- **Genel pass^k oranı:** ${report.overallPassKRate}`,
    `- **Eşik:** ${thresholdLabel}`,
  ];

  if (report.totalTokens) {
    lines.push(`- **Toplam token (giriş/çıkış):** ${report.totalTokens.input}/${report.totalTokens.output}`);
  }

  lines.push(
    '',
    '| Görev | Kritik | Deneme | Geçen | pass^k | Tur | Süre (sn) | Token |',
    '| --- | --- | ---: | ---: | --- | ---: | ---: | --- |',
  );

  for (const task of report.tasks) {
    const passKCell = report.dryRun
      ? (task.passes === task.attempts ? 'dry-run' : 'hayır')
      : (task.passK ? 'evet' : 'hayır');
    const iterCell = task.totalIterations === null || task.totalIterations === undefined
      ? '-'
      : String(task.totalIterations);
    lines.push(
      `| ${task.id} | ${task.critical ? 'evet' : 'hayır'} | ${task.attempts} | ${task.passes} | ${passKCell} | ${iterCell} | ${task.durationSeconds} | ${formatTokensCell(task.tokens)} |`,
    );
  }

  const failedAttempts = [];
  for (const task of report.tasks) {
    for (const attempt of task.attemptResults) {
      if (!attempt.passed) {
        const detail = attempt.error
          ?? attempt.zeroshotReason
          ?? attempt.hiddenCheckFailures?.[0]
          ?? attempt.gateReason
          ?? `verdict=${attempt.verdict}`;
        failedAttempts.push(`- \`${task.id}\` #${attempt.attempt}: ${detail}`);
      }
    }
  }
  if (failedAttempts.length > 0) {
    lines.push('', '## Başarısız Denemeler', '', ...failedAttempts);
  }

  return `${lines.join('\n')}\n`;
}

export async function runGolden(config, options = {}, deps = {}) {
  const {
    ids,
    repeat: rawRepeat = 3,
    risk: rawRisk,
    dryRun = false,
    keep = false,
    quotaFile,
    workerPolicy,
    threshold: optionThreshold,
  } = options;

  const repeat = parseRepeat(rawRepeat);
  const overrideRisk = parseRisk(rawRisk);
  if (quotaFile && !dryRun) {
    throw new GoldenUsageError('--quota-file yalnız --dry-run ile kullanılabilir');
  }
  const explicitThreshold = optionThreshold === undefined ? undefined : parseThreshold(optionThreshold);

  const {
    goldenDir = defaultGoldenFixturesDir,
    manifestPath,
    accept = runAcceptance,
    appendLedgerEvent = appendEvent,
    clock = () => new Date(),
    runsRoot = resolve('runs'),
    env = zeroshotEnv(config),
    // Forwarded runAcceptance dependencies
    route,
    refresh,
    select,
    submit,
    validate,
    capture,
    runVisibleTests,
    hiddenCheck,
    hiddenCheckTimeoutMs,
    worktreesDir,
    tempBaseDir,
  } = deps;

  const redact = deps.redact ?? secretRedactor(env, config?.lanes);
  const resolvedGoldenDir = resolve(goldenDir);
  const resolvedManifestPath = manifestPath ? resolve(manifestPath) : join(resolvedGoldenDir, 'manifest.json');

  const manifest = await loadGoldenManifest(resolvedManifestPath);
  const selectedTasks = selectGoldenTasks(manifest.tasks, ids);
  const effectiveThreshold = explicitThreshold !== undefined ? explicitThreshold : manifest.threshold;

  // Verify every selected task fixture exists before starting runs.
  for (const task of selectedTasks) {
    const taskFixturesDir = join(resolvedGoldenDir, task.id);
    const seedDir = join(taskFixturesDir, 'seed');
    const taskJsonPath = join(taskFixturesDir, 'task.json');
    if (!(await isDirectory(seedDir)) || !(await isFile(taskJsonPath))) {
      throw new GoldenUsageError(`Altın görev fixture dosyaları eksik: ${taskFixturesDir}`);
    }
  }

  const startedAt = clock();
  const startedAtMs = startedAt.getTime();
  let reportDir;
  try {
    reportDir = await createRunDir(startedAt, 'golden-', runsRoot);
  } catch (error) {
    throw new GoldenUsageError(`Altın görev rapor dizini oluşturulamadı: ${error.message}`, { cause: error });
  }
  const attemptsRunsRoot = join(reportDir, 'attempts');
  const reportJsonPath = join(reportDir, 'report.json');
  const reportMdPath = join(reportDir, 'report.md');

  // Team ledger parent task (live mode only; failures never change the verdict).
  const ledgerEnv = resolveLedgerEnv(env);
  const parentTaskId = !dryRun
    ? (isValidTaskId(env?.TEAM_TASK_ID) ? env.TEAM_TASK_ID : newTaskId(startedAt))
    : undefined;
  const grandParentId = !dryRun && isValidTaskId(env?.TEAM_PARENT_ID) ? env.TEAM_PARENT_ID : undefined;
  const parentBase = !dryRun ? {
    task_id: parentTaskId,
    ...(grandParentId ? { parent_id: grandParentId } : {}),
    source: 'accept',
    title: defaultGoldenTitle,
    cwd: resolve(process.cwd()),
    ...(overrideRisk ? { risk: overrideRisk } : {}),
  } : null;

  const emitParent = async (fields, tsDate) => {
    if (dryRun || !parentBase) return;
    try {
      const res = await appendLedgerEvent({ ...parentBase, ...fields }, { env: ledgerEnv, now: tsDate });
      if (!res?.ok && res?.warning) console.error(redact(`Takım defteri uyarısı: ${res.warning}`));
    } catch (error) {
      console.error(redact(`Takım defteri uyarısı: ${formatThrown(error)}`));
    }
  };

  await emitParent({ state: 'submitted', phase: 'queued' }, startedAt);
  await emitParent({ state: 'working' }, startedAt);

  const taskResults = [];

  for (const task of selectedTasks) {
    const taskFixturesDir = join(resolvedGoldenDir, task.id);
    const effectiveRisk = overrideRisk ?? task.risk ?? 'small';
    const attemptResults = [];

    for (let attempt = 1; attempt <= repeat; attempt += 1) {
      const attemptStartMs = clock().getTime();
      const childBaseEnv = stripEnvKey(env, 'TEAM_TASK_ID');
      const childEnv = parentTaskId
        ? { ...childBaseEnv, TEAM_PARENT_ID: parentTaskId }
        : childBaseEnv;

      const acceptOptions = {
        dryRun,
        keep,
        ...(quotaFile ? { quotaFile } : {}),
        ...(workerPolicy ? { workerPolicy } : {}),
        title: `${task.id} #${attempt}`,
        risk: effectiveRisk,
        attempt,
      };

      const acceptDeps = {
        fixturesDir: taskFixturesDir,
        runsRoot: attemptsRunsRoot,
        env: childEnv,
        clock,
        redact,
        appendLedgerEvent,
        ...(route !== undefined ? { route } : {}),
        ...(refresh !== undefined ? { refresh } : {}),
        ...(select !== undefined ? { select } : {}),
        ...(submit !== undefined ? { submit } : {}),
        ...(validate !== undefined ? { validate } : {}),
        ...(capture !== undefined ? { capture } : {}),
        ...(runVisibleTests !== undefined ? { runVisibleTests } : {}),
        ...(hiddenCheck !== undefined ? { hiddenCheck } : {}),
        ...(hiddenCheckTimeoutMs !== undefined ? { hiddenCheckTimeoutMs } : {}),
        ...(worktreesDir !== undefined ? { worktreesDir } : {}),
        ...(tempBaseDir !== undefined ? { tempBaseDir } : {}),
      };

      try {
        const res = await accept(config, acceptOptions, acceptDeps);
        const rep = res?.report ?? {};
        const passed = dryRun
          ? (rep.verdict === 'dry-run' && res?.exitCode === 0)
          : (rep.verdict === 'pass' && res?.exitCode === 0);
        const durationSeconds = typeof rep.durationSeconds === 'number' && Number.isFinite(rep.durationSeconds)
          ? rep.durationSeconds
          : Number(Math.max(0, (clock().getTime() - attemptStartMs) / 1000).toFixed(3));
        attemptResults.push({
          attempt,
          passed,
          infraError: false,
          verdict: rep.verdict ?? (passed ? (dryRun ? 'dry-run' : 'pass') : 'fail'),
          exitCode: res?.exitCode ?? (passed ? 0 : 1),
          runId: rep.runId ?? null,
          reportJsonPath: res?.reportJsonPath ?? null,
          writerLane: rep.writerLane ?? null,
          reviewerLanes: rep.reviewerLanes ?? null,
          iterationCount: Number.isSafeInteger(rep.iterationCount) ? rep.iterationCount : null,
          durationSeconds,
          tokenUsage: rep.tokenUsage ?? null,
          zeroshotStatus: rep.zeroshotStatus ?? null,
          zeroshotReason: rep.zeroshotReason ?? null,
          hiddenCheckFailures: Array.isArray(rep.hiddenCheckFailures) ? rep.hiddenCheckFailures : [],
          gateReason: rep.gate?.reason ?? null,
          error: null,
        });
      } catch (error) {
        const durationSeconds = Number(Math.max(0, (clock().getTime() - attemptStartMs) / 1000).toFixed(3));
        attemptResults.push({
          attempt,
          passed: false,
          infraError: true,
          verdict: 'fail',
          exitCode: 1,
          runId: null,
          reportJsonPath: null,
          writerLane: null,
          reviewerLanes: null,
          iterationCount: null,
          durationSeconds,
          tokenUsage: null,
          zeroshotStatus: 'infra-error',
          zeroshotReason: null,
          hiddenCheckFailures: [],
          gateReason: null,
          error: redact(formatThrown(error)),
        });
      }
    }

    const passes = attemptResults.filter((a) => a.passed).length;
    const passK = attemptResults.length > 0 && passes === attemptResults.length;
    const knownIterations = attemptResults
      .map((a) => a.iterationCount)
      .filter((n) => Number.isSafeInteger(n) && n >= 0);
    const totalIterations = knownIterations.length > 0
      ? knownIterations.reduce((sum, n) => sum + n, 0)
      : null;
    const taskDurationSeconds = Number(
      attemptResults.reduce((sum, a) => sum + (a.durationSeconds || 0), 0).toFixed(3),
    );
    const taskTokens = sumTokens(attemptResults.map((a) => a.tokenUsage));

    taskResults.push({
      id: task.id,
      title: task.title,
      critical: task.critical,
      risk: effectiveRisk,
      attempts: attemptResults.length,
      passes,
      passK,
      passRate: attemptResults.length > 0 ? Number((passes / attemptResults.length).toFixed(4)) : 0,
      totalIterations,
      durationSeconds: taskDurationSeconds,
      tokens: taskTokens,
      attemptResults,
    });
  }

  const verdictInfo = computeGoldenVerdict({
    taskResults,
    threshold: effectiveThreshold,
    dryRun,
  });

  const finishedAt = clock();
  const durationSeconds = Number(Math.max(0, (finishedAt.getTime() - startedAtMs) / 1000).toFixed(3));
  const totalTokens = sumTokens(taskResults.map((t) => t.tokens));

  const report = {
    timestamp: startedAt.toISOString(),
    verdict: verdictInfo.verdict,
    dryRun,
    repeat,
    risk: overrideRisk ?? null,
    threshold: verdictInfo.threshold,
    allCriticalPassed: verdictInfo.allCriticalPassed,
    criticalPassKRate: verdictInfo.criticalPassKRate,
    overallPassKRate: verdictInfo.overallPassKRate,
    durationSeconds,
    totalTokens,
    ...(parentTaskId ? { teamTaskId: parentTaskId } : {}),
    tasks: taskResults,
  };

  await writeRunJson(reportJsonPath, report, redact);
  await writeFile(reportMdPath, redact(formatGoldenReportMarkdown(report)), { flag: 'wx', flush: true });

  if (!dryRun) {
    const failedTasks = taskResults.filter((t) => !t.passK).map((t) => `${t.id}(${t.passes}/${t.attempts})`);
    const failSummary = failedTasks.length > 0
      ? `pass^${repeat} fail: ${failedTasks.join(', ')}`
      : `verdict=${verdictInfo.verdict}`;
    await emitParent({
      state: verdictInfo.verdict === 'pass' ? 'completed' : 'failed',
      ...(totalTokens ? { tokens: totalTokens } : {}),
      duration_s: durationSeconds,
      result_ref: resolve(reportJsonPath),
      ...(verdictInfo.verdict === 'pass' ? {} : { summary: truncate(redact(failSummary), 300) }),
    }, finishedAt);
  }

  return {
    report,
    reportDir,
    reportJsonPath,
    reportMdPath,
    exitCode: verdictInfo.exitCode,
  };
}
