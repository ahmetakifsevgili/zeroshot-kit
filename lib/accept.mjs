import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RESULT_MARKER } from '../fixtures/acceptance/hidden-check.mjs';
import { defaultWorktreesDir } from './clean.mjs';
import { zeroshotEnv } from './config.mjs';
import { secretRedactor } from './connections.mjs';
import { appendEvent, extractTokens, isValidTaskId, newTaskId, resolveLedgerEnv, truncate } from './ledger.mjs';
import { captureProgram } from './process.mjs';
import {
  createRunDir, prepareRouting, refreshLaunchQuota, runOptions, runTask, selectTaskLanes,
  validateTask, writeRunJson,
} from './run.mjs';
import { readOptionalJson, runShell, testEnvironment, testTimeoutMs } from './test-gate.mjs';

export const defaultAcceptanceFixturesDir = fileURLToPath(new URL('../fixtures/acceptance', import.meta.url));
export const defaultAcceptanceTitle = 'kit acceptance';
export const defaultAcceptanceRisk = 'small';
export const defaultHiddenCheckTimeoutMs = 15_000;

export class AcceptUsageError extends Error {}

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

export function acceptOptions(values = {}) {
  const dryRun = Boolean(values['dry-run']);
  const keep = Boolean(values.keep);
  const quotaFile = values['quota-file'];
  const workerPolicy = values['worker-policy'];
  if (quotaFile && !dryRun) {
    throw new AcceptUsageError('--quota-file yalnız --dry-run ile kullanılabilir');
  }
  return { dryRun, keep, quotaFile, workerPolicy };
}

function splitNormalizedLines(text) {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export function verifyAppendOnlyGate(seedContent, currentContent) {
  if (typeof seedContent !== 'string' || typeof currentContent !== 'string') {
    return { ok: false, reason: 'Test dosya içeriği okunamadı' };
  }
  const seedLines = splitNormalizedLines(seedContent);
  const currentLines = splitNormalizedLines(currentContent);
  let seedIndex = 0;
  for (const line of currentLines) {
    if (seedIndex < seedLines.length && line === seedLines[seedIndex]) {
      seedIndex += 1;
    }
  }
  if (seedIndex === seedLines.length) {
    return { ok: true, reason: null };
  }
  return {
    ok: false,
    reason: `Seed test satırı eksik veya sırası değişmiş (#${seedIndex + 1}): ${seedLines[seedIndex]}`,
    missingLineNumber: seedIndex + 1,
    missingLine: seedLines[seedIndex],
  };
}

async function listSeedTestFiles(seedDir) {
  const testRoot = join(seedDir, 'test');
  const found = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        found.push(relative(seedDir, fullPath));
      }
    }
  }
  await walk(testRoot);
  return found;
}

export async function checkSeedTestGate(seedDir, targetDir, relPath) {
  const relPaths = typeof relPath === 'string' && relPath
    ? [relPath]
    : await listSeedTestFiles(seedDir);
  if (relPaths.length === 0) {
    return { ok: false, reason: 'Seed test dosyası bulunamadı' };
  }
  for (const fileRelPath of relPaths) {
    let seedContent;
    try {
      seedContent = await readFile(join(seedDir, fileRelPath), 'utf8');
    } catch (error) {
      return { ok: false, reason: `Seed test dosyası okunamadı (${fileRelPath}): ${error.message}` };
    }
    let currentContent;
    try {
      currentContent = await readFile(join(targetDir, fileRelPath), 'utf8');
    } catch (error) {
      return { ok: false, reason: `Hedef test dosyası okunamadı (${fileRelPath}): ${error.message}` };
    }
    const result = verifyAppendOnlyGate(seedContent, currentContent);
    if (!result.ok) return result;
  }
  return { ok: true, reason: null };
}

export function computeVerdict({
  zeroshotSucceeded = false,
  visibleTestOk = false,
  hiddenCheckOk = false,
  gateOk = false,
  dryRun = false,
  planSucceeded = false,
} = {}) {
  if (dryRun) {
    return planSucceeded
      ? { verdict: 'dry-run', exitCode: 0 }
      : { verdict: 'fail', exitCode: 1 };
  }
  const ok = Boolean(zeroshotSucceeded && visibleTestOk && hiddenCheckOk && gateOk);
  return { verdict: ok ? 'pass' : 'fail', exitCode: ok ? 0 : 1 };
}

function samePath(a, b) {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function isStrictlyUnder(childPath, rootPath) {
  const normChild = process.platform === 'win32' ? resolve(childPath).toLowerCase() : resolve(childPath);
  const normRoot = process.platform === 'win32' ? resolve(rootPath).toLowerCase() : resolve(rootPath);
  const rel = relative(normRoot, normChild);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel);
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

async function initSeedRepo(seedDir, tempRepo, { capture, env }) {
  try {
    await cp(seedDir, tempRepo, { recursive: true });
    try {
      await capture('git', ['-C', tempRepo, 'init', '-b', 'main'], { env, timeout: 30_000 });
    } catch {
      await capture('git', ['-C', tempRepo, 'init'], { env, timeout: 30_000 });
    }
    await capture('git', ['-C', tempRepo, 'config', 'user.name', 'Zeroshot Acceptance'], { env, timeout: 15_000 });
    await capture('git', ['-C', tempRepo, 'config', 'user.email', 'acceptance@zeroshot.local'], { env, timeout: 15_000 });
    await capture('git', ['-C', tempRepo, 'add', '-A'], { env, timeout: 15_000 });
    await capture('git', ['-C', tempRepo, 'commit', '-m', 'seed'], { env, timeout: 30_000 });
  } catch (error) {
    throw new AcceptUsageError(`Geçici seed deposu hazırlanamadı: ${error.message}`, { cause: error });
  }
}

function parseWorktreeList(porcelain) {
  const entries = [];
  let current = null;
  for (const rawLine of porcelain.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current?.path) entries.push(current);
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current?.path) entries.push(current);
      current = { path: line.slice('worktree '.length).trim(), branch: null };
    } else if (current && line.startsWith('branch ')) {
      const ref = line.slice('branch '.length).trim();
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    }
  }
  if (current?.path) entries.push(current);
  return entries;
}

async function readBranchName(dir, { capture, env }) {
  try {
    const branch = (await capture('git', ['--no-optional-locks', '-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      env, timeout: 15_000,
    })).trim();
    return branch && branch !== 'HEAD' ? branch : null;
  } catch {
    return null;
  }
}

async function locateResultWorktree({ tempRepo, tempRoot, runResult, decision, worktreesDir, capture, env }) {
  const explicitPaths = [
    runResult?.worktreePath,
    decision?.worktreePath,
    decision?.terminalResult?.worktreePath,
    decision?.terminalResult?.output?.worktreePath,
  ].filter((value) => typeof value === 'string' && value.trim());

  for (const candidate of explicitPaths) {
    const resolved = resolve(candidate);
    if (await isDirectory(resolved)) {
      const branch = runResult?.branch ?? decision?.branch ?? await readBranchName(resolved, { capture, env });
      return { targetDir: resolved, branch };
    }
  }

  const runId = runResult?.runId ?? decision?.runId;
  if (typeof runId === 'string' && runId.trim() && worktreesDir) {
    const candidate = join(resolve(worktreesDir), runId);
    if (await isDirectory(candidate)) {
      const branch = runResult?.branch ?? decision?.branch ?? await readBranchName(candidate, { capture, env });
      return { targetDir: candidate, branch };
    }
  }

  try {
    const porcelain = await capture('git', ['--no-optional-locks', '-C', tempRepo, 'worktree', 'list', '--porcelain'], {
      env, timeout: 15_000,
    });
    const entries = parseWorktreeList(porcelain);
    const realTempRepo = await realpath(tempRepo).catch(() => resolve(tempRepo));
    for (const entry of entries) {
      if (!(await isDirectory(entry.path))) continue;
      const realEntry = await realpath(entry.path).catch(() => resolve(entry.path));
      if (!samePath(realEntry, realTempRepo)) {
        return {
          targetDir: entry.path,
          branch: entry.branch ?? runResult?.branch ?? decision?.branch ?? await readBranchName(entry.path, { capture, env }),
        };
      }
    }
  } catch {
    // Fall through to branch lookup.
  }

  const branch = runResult?.branch ?? decision?.branch ?? null;
  if (branch) {
    try {
      await capture('git', ['--no-optional-locks', '-C', tempRepo, 'rev-parse', '--verify', `refs/heads/${branch}`], {
        env, timeout: 15_000,
      });
      const verifyDir = join(tempRoot, 'verify');
      await capture('git', ['-C', tempRepo, 'worktree', 'add', '--detach', verifyDir, `refs/heads/${branch}`], {
        env, timeout: 30_000,
      });
      return { targetDir: verifyDir, branch };
    } catch {
      // Branch not available locally.
    }
  }

  return { targetDir: null, branch };
}

function countIterationsFromLog(logText) {
  const executions = new Set();
  let workerNodeEvents = 0;
  for (const line of logText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!event || typeof event !== 'object') continue;
    for (const snapshot of [event, event.data, event.run, event.status, event.data?.status, event.run?.status]) {
      if (!snapshot || typeof snapshot !== 'object') continue;
      if (snapshot.node === 'worker') {
        if (typeof snapshot.execution === 'string' && snapshot.execution) executions.add(snapshot.execution);
        else workerNodeEvents += 1;
      }
      if (Array.isArray(snapshot.activeExecutions)) {
        for (const execution of snapshot.activeExecutions) {
          if (execution?.node === 'worker' && typeof execution.execution === 'string' && execution.execution) {
            executions.add(execution.execution);
          }
        }
      }
    }
  }
  if (executions.size > 0) return executions.size;
  return workerNodeEvents > 0 ? workerNodeEvents : null;
}

async function readRunArtifacts(runDir) {
  if (!runDir) return { decision: null, iterationCount: null };
  let decision = null;
  try {
    const raw = await readFile(join(runDir, 'decision.json'), 'utf8');
    decision = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    decision = null;
  }

  let iterationCount = null;
  const directCount = decision?.iterationCount
    ?? decision?.terminalResult?.iterationCount
    ?? decision?.terminalResult?.iterations;
  if (Number.isSafeInteger(directCount) && directCount >= 0) {
    iterationCount = directCount;
  } else {
    try {
      const logText = await readFile(join(runDir, 'run.jsonl'), 'utf8');
      iterationCount = countIterationsFromLog(logText);
    } catch {
      iterationCount = null;
    }
    if (iterationCount === null && decision?.firstPass === true) {
      iterationCount = 1;
    }
  }

  return { decision, iterationCount };
}

export function runHiddenCheckIsolated(targetDir, {
  checkerPath = join(defaultAcceptanceFixturesDir, 'hidden-check.mjs'),
  timeoutMs = defaultHiddenCheckTimeoutMs,
  env = process.env,
  redact = (text) => text,
} = {}) {
  return new Promise((resolveResult) => {
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    const maxOutput = 256 * 1024;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult(result);
    };

    let child;
    try {
      child = spawn(process.execPath, [checkerPath, resolve(targetDir)], {
        env: testEnvironment(env),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      finish({ ok: false, failures: [redact(`Gizli kontrol başlatılamadı: ${formatThrown(error)}`)] });
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill race.
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      finish({ ok: false, failures: [`Gizli kontrol zaman aşımına uğradı (${timeoutMs}ms)`] });
    }, timeoutMs);

    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout = (stdout + chunk).slice(-maxOutput);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-8000);
    });
    child.once('error', (error) => {
      finish({ ok: false, failures: [redact(`Gizli kontrol çalıştırılamadı: ${formatThrown(error)}`)] });
    });
    child.once('close', (code, signal) => {
      if (timedOut) return;
      const lines = stdout.split(/\r?\n/);
      let markerLine = null;
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        if (lines[index].startsWith(RESULT_MARKER)) {
          markerLine = lines[index].slice(RESULT_MARKER.length);
          break;
        }
      }
      if (code !== 0 || signal || markerLine === null) {
        const detail = stderr.trim() ? `: ${redact(stderr.trim().slice(-500))}` : '';
        finish({
          ok: false,
          failures: [`Gizli kontrol süreci beklenmedik şekilde sonlandı (code=${code ?? 'null'}, signal=${signal ?? 'none'})${detail}`],
        });
        return;
      }
      try {
        const parsed = JSON.parse(markerLine);
        finish({
          ok: Boolean(parsed?.ok),
          failures: Array.isArray(parsed?.failures) ? parsed.failures.map((item) => redact(String(item))) : [],
        });
      } catch (error) {
        finish({ ok: false, failures: [redact(`Gizli kontrol çıktısı ayrıştırılamadı: ${formatThrown(error)}`)] });
      }
    });
  });
}

async function defaultRunVisibleTests({ cwd, command, timeoutSec, env, redact }) {
  const result = await runShell(command, testTimeoutMs(timeoutSec, 'visible test timeout'), {
    cwd,
    env: testEnvironment(env),
    redact,
  });
  return {
    exitCode: result.code,
    timedOut: result.timedOut,
    ok: !result.timedOut && result.code === 0,
    output: result.output,
  };
}

export function formatReportMarkdown(report) {
  const verdictLabel = {
    pass: 'GEÇTİ (pass)',
    fail: 'KALDI (fail)',
    'dry-run': 'KURU KOŞU (dry-run)',
  }[report.verdict] ?? report.verdict;

  const reviewers = report.reviewerLanes
    ? `kabul=${report.reviewerLanes.acceptance ?? '-'}, kod=${report.reviewerLanes.code ?? '-'}`
    : '-';

  const lines = [
    '# Kabul Testi Raporu',
    '',
    `- **Sonuç:** ${verdictLabel}`,
    `- **Tarih (UTC):** ${report.timestamp}`,
    `- **Süre:** ${report.durationSeconds} sn`,
    `- **Zeroshot durumu:** ${report.zeroshotStatus ?? '-'}${report.zeroshotReason ? ` (${report.zeroshotReason})` : ''}`,
    `- **Yazar şeridi:** ${report.writerLane ?? '-'}`,
    `- **İnceleyici şeritleri:** ${reviewers}`,
    `- **Tur sayısı:** ${report.iterationCount ?? '-'}`,
  ];

  if (!report.dryRun) {
    lines.push(`- **Görünür test çıkış kodu:** ${report.visibleTestExitCode ?? 'yok'}`);
    lines.push(`- **Gizli kontrol:** ${report.hiddenCheck?.ok ? 'geçti' : `kaldı (${report.hiddenCheckFailures.length} hata)`}`);
    lines.push(`- **Test kapısı (append-only):** ${report.gate?.ok ? 'geçti' : `kaldı${report.gate?.reason ? ` (${report.gate.reason})` : ''}`}`);
  }

  if (report.tokenUsage) {
    lines.push(`- **Token kullanımı:** ${JSON.stringify(report.tokenUsage)}`);
  }
  if (report.quotaDelta) {
    lines.push(`- **Kota farkı:** ${JSON.stringify(report.quotaDelta)}`);
  }
  if (report.runDir) {
    lines.push(`- **Koşu dizini:** ${report.runDir}`);
  }
  if (report.branch) {
    lines.push(`- **Dal:** ${report.branch}`);
  }
  if (report.hiddenCheckFailures?.length) {
    lines.push('', '## Gizli Kontrol Hataları', '');
    for (const failure of report.hiddenCheckFailures) {
      lines.push(`- ${failure}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export async function runAcceptance(config, options = {}, deps = {}) {
  const {
    dryRun = false,
    keep = false,
    quotaFile,
    workerPolicy,
    title = defaultAcceptanceTitle,
    risk = defaultAcceptanceRisk,
    attempt,
    seedTestPath,
  } = options;
  const {
    route = prepareRouting,
    refresh = refreshLaunchQuota,
    select = selectTaskLanes,
    submit = runTask,
    validate = validateTask,
    capture = captureProgram,
    runVisibleTests = defaultRunVisibleTests,
    hiddenCheck,
    hiddenCheckTimeoutMs = defaultHiddenCheckTimeoutMs,
    appendLedgerEvent = appendEvent,
    clock = () => new Date(),
    runsRoot = resolve('runs'),
    worktreesDir = defaultWorktreesDir(config),
    fixturesDir = defaultAcceptanceFixturesDir,
    tempBaseDir = tmpdir(),
    env = zeroshotEnv(config),
  } = deps;

  const redact = deps.redact ?? secretRedactor(env, config?.lanes);
  const resolvedFixturesDir = resolve(fixturesDir);
  const seedDir = join(resolvedFixturesDir, 'seed');
  const taskPath = join(resolvedFixturesDir, 'task.json');
  const checkerPath = join(resolvedFixturesDir, 'hidden-check.mjs');
  const runHiddenCheck = hiddenCheck ?? ((dir) => runHiddenCheckIsolated(dir, {
    checkerPath,
    timeoutMs: hiddenCheckTimeoutMs,
    env,
    redact,
  }));

  if (!(await isDirectory(seedDir)) || !(await isFile(taskPath))) {
    throw new AcceptUsageError(`Kabul testi fixture dosyaları bulunamadı: ${resolvedFixturesDir}`);
  }

  const seedKitConfig = (await readOptionalJson(seedDir, 'zs-kit.json'))?.value ?? {};
  const visibleTestCommand = seedKitConfig.testCommand ?? 'npm test';
  const visibleTestTimeoutSec = Number(seedKitConfig.timeoutSec ?? seedKitConfig.testTimeout ?? 120);
  if (!Number.isFinite(visibleTestTimeoutSec) || visibleTestTimeoutSec <= 0) {
    throw new AcceptUsageError('Seed zs-kit.json zaman aşımı geçersiz');
  }

  const startedAt = clock();
  const startedAtMs = startedAt.getTime();
  const resolvedTempBase = resolve(tempBaseDir);
  let tempRoot = null;
  try {
    await mkdir(resolvedTempBase, { recursive: true });
    tempRoot = await mkdtemp(join(resolvedTempBase, 'zs-kit-accept-'));
  } catch (error) {
    throw new AcceptUsageError(`Geçici dizin oluşturulamadı: ${error.message}`, { cause: error });
  }
  const tempRepo = join(tempRoot, 'repo');

  try {
    await initSeedRepo(seedDir, tempRepo, { capture, env });

    const task = {
      cwd: tempRepo,
      input: taskPath,
      title,
      risk,
    };

    let runOpts;
    try {
      runOpts = runOptions({
        worktree: true,
        'dry-run': dryRun,
        ...(quotaFile ? { 'quota-file': quotaFile } : {}),
      });
      await validate(task);
    } catch (error) {
      throw new AcceptUsageError(error.message, { cause: error });
    }

    const routeValues = {
      ...(quotaFile ? { 'quota-file': quotaFile } : {}),
      ...(workerPolicy ? { 'worker-policy': workerPolicy } : {}),
    };

    const routing = await route(config, routeValues, { env, clock, runsRoot });
    if (!dryRun) await refresh(config, routing);
    const selection = select(config, task, routing);

    const ledgerEnv = resolveLedgerEnv(env);
    const acceptTaskId = !dryRun
      ? (isValidTaskId(env?.TEAM_TASK_ID) ? env.TEAM_TASK_ID : newTaskId(startedAt))
      : undefined;
    const acceptParentId = !dryRun && isValidTaskId(env?.TEAM_PARENT_ID) ? env.TEAM_PARENT_ID : undefined;
    const resolvedTempRepo = resolve(tempRepo);
    const acceptBase = !dryRun ? {
      task_id: acceptTaskId,
      ...(acceptParentId ? { parent_id: acceptParentId } : {}),
      source: 'accept',
      title: truncate(redact(title), 120),
      ...(basename(resolvedTempRepo) ? { project: basename(resolvedTempRepo) } : {}),
      cwd: resolvedTempRepo,
      risk,
      ...(Number.isInteger(attempt) && attempt >= 1 ? { attempt } : {}),
    } : null;
    let ledgerStarted = false;
    let ledgerClosed = false;
    const emitAccept = async (fields, tsDate) => {
      if (dryRun || !acceptBase) return;
      try {
        const res = await appendLedgerEvent({ ...acceptBase, ...fields }, { env: ledgerEnv, now: tsDate });
        if (!res?.ok && res?.warning) console.error(redact(`Takım defteri uyarısı: ${res.warning}`));
      } catch (error) {
        console.error(redact(`Takım defteri uyarısı: ${formatThrown(error)}`));
      }
    };

    await emitAccept({ state: 'submitted', phase: 'queued' }, startedAt);
    ledgerStarted = true;
    await emitAccept({
      state: 'working',
      ...(selection?.worker?.id ? { lane: selection.worker.id } : {}),
    }, startedAt);

    let runResult;
    try {
      if (selection.blocked) {
        runResult = { ...selection, exitCode: 3 };
      } else {
        runResult = await submit(config, task, runOpts, routing, selection, { runsRoot });
      }
    } catch (error) {
      if (ledgerStarted && !ledgerClosed) {
        const failAt = clock();
        const failDuration = Number(Math.max(0, (failAt.getTime() - startedAtMs) / 1000).toFixed(3));
        ledgerClosed = true;
        await emitAccept({
          state: 'failed',
          ...(selection?.worker?.id ? { lane: selection.worker.id } : {}),
          duration_s: failDuration,
          summary: truncate(redact(formatThrown(error)), 300),
        }, failAt);
      }
      throw error;
    }

    const { decision, iterationCount: logIterations } = await readRunArtifacts(runResult?.runDir);
    const effectiveSelection = decision?.selection ?? selection;
    const terminalResult = runResult?.terminalResult ?? decision?.terminalResult ?? null;
    const iterationCount = runResult?.iterationCount ?? logIterations ?? null;
    const tokenUsage = decision?.tokenUsage ?? runResult?.tokenUsage ?? null;
    const quotaDelta = decision?.quotaDelta ?? runResult?.quotaDelta ?? null;

    let zeroshotStatus;
    let zeroshotReason;
    let zeroshotSucceeded = false;
    let planSucceeded = false;

    if (selection.blocked || runResult?.blocked) {
      zeroshotStatus = 'blocked';
      zeroshotReason = runResult?.reason ?? selection.reason ?? null;
    } else if (dryRun) {
      planSucceeded = runResult?.exitCode === 0;
      zeroshotStatus = planSucceeded ? 'dry-run' : 'failed';
      zeroshotReason = effectiveSelection?.reason ?? runResult?.reason ?? null;
    } else {
      zeroshotStatus = terminalResult?.status ?? (runResult?.exitCode === 0 ? 'succeeded' : runResult?.exitCode === 5 ? 'incomplete' : 'failed');
      zeroshotReason = terminalResult?.reason ?? terminalResult?.error ?? terminalResult?.message ?? runResult?.reason ?? null;
      zeroshotSucceeded = zeroshotStatus === 'succeeded' && (runResult?.exitCode === 0 || runResult?.exitCode === undefined);
    }

    let targetDir = null;
    let branch = runResult?.branch ?? decision?.branch ?? null;
    let visibleTestExitCode = null;
    let visibleTestOk = false;
    let hiddenCheckResult = { ok: null, failures: [] };
    let gateResult = { ok: null, reason: null };

    if (!dryRun) {
      const located = await locateResultWorktree({
        tempRepo, tempRoot, runResult, decision, worktreesDir, capture, env,
      });
      targetDir = located.targetDir;
      branch = located.branch ?? branch;

      if (targetDir) {
        const visible = await runVisibleTests({
          cwd: targetDir,
          command: visibleTestCommand,
          timeoutSec: visibleTestTimeoutSec,
          env,
          redact,
        });
        visibleTestExitCode = visible.exitCode ?? null;
        visibleTestOk = Boolean(visible.ok);

        try {
          const hidden = await runHiddenCheck(targetDir);
          hiddenCheckResult = {
            ok: Boolean(hidden?.ok),
            failures: Array.isArray(hidden?.failures) ? hidden.failures.map(String) : [],
          };
        } catch (error) {
          hiddenCheckResult = {
            ok: false,
            failures: [redact(`Gizli kontrol hata verdi: ${formatThrown(error)}`)],
          };
        }

        gateResult = await checkSeedTestGate(seedDir, targetDir, seedTestPath);
      } else {
        visibleTestExitCode = null;
        visibleTestOk = false;
        hiddenCheckResult = { ok: false, failures: ['Sonuç worktree/dal dizini bulunamadı'] };
        gateResult = { ok: false, reason: 'Sonuç worktree/dal dizini bulunamadı' };
      }
    }

    const { verdict, exitCode } = computeVerdict({
      zeroshotSucceeded,
      visibleTestOk,
      hiddenCheckOk: Boolean(hiddenCheckResult.ok),
      gateOk: Boolean(gateResult.ok),
      dryRun,
      planSucceeded,
    });

    const finishedAt = clock();
    const durationSeconds = Number(Math.max(0, (finishedAt.getTime() - startedAtMs) / 1000).toFixed(3));

    const report = {
      timestamp: startedAt.toISOString(),
      verdict,
      dryRun,
      zeroshotStatus,
      zeroshotReason,
      runId: runResult?.runId ?? decision?.runId ?? null,
      runDir: runResult?.runDir ?? null,
      worktreePath: targetDir,
      branch,
      writerLane: effectiveSelection?.worker?.id ?? null,
      reviewerLanes: {
        acceptance: effectiveSelection?.acceptance?.id ?? null,
        code: effectiveSelection?.code?.id ?? null,
      },
      iterationCount,
      durationSeconds,
      tokenUsage,
      quotaDelta,
      visibleTestExitCode,
      hiddenCheck: hiddenCheckResult,
      hiddenCheckFailures: hiddenCheckResult.failures,
      gate: gateResult,
      checks: {
        zeroshotSucceeded,
        visibleTestsPassed: visibleTestOk,
        hiddenCheckOk: Boolean(hiddenCheckResult.ok),
        gateOk: Boolean(gateResult.ok),
      },
      tempRepoKept: keep,
      ...(keep ? { tempRepoDir: tempRepo } : {}),
    };

    const reportDir = await createRunDir(startedAt, 'accept-', runsRoot);
    const reportJsonPath = join(reportDir, 'report.json');
    const reportMdPath = join(reportDir, 'report.md');
    await writeRunJson(reportJsonPath, report, redact);
    await writeFile(reportMdPath, redact(formatReportMarkdown(report)), { flag: 'wx', flush: true });

    if (!dryRun) {
      const tokens = extractTokens(tokenUsage);
      const failSummary = zeroshotReason
        ?? (hiddenCheckResult.failures?.[0])
        ?? gateResult.reason
        ?? `verdict=${verdict}`;
      ledgerClosed = true;
      await emitAccept({
        state: verdict === 'pass' ? 'completed' : 'failed',
        ...(report.runId ? { run_id: report.runId } : {}),
        ...(report.writerLane ? { lane: report.writerLane } : {}),
        ...(tokens ? { tokens } : {}),
        duration_s: durationSeconds,
        result_ref: resolve(reportJsonPath),
        ...(verdict === 'pass' ? {} : { summary: truncate(redact(String(failSummary)), 300) }),
      }, finishedAt);
    }

    return { report, reportDir, reportJsonPath, reportMdPath, exitCode };
  } finally {
    if (tempRoot && !keep && isStrictlyUnder(tempRoot, resolvedTempBase)) {
      await rm(tempRoot, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
  }
}
