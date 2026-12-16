import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { constants as fsConstants } from 'node:fs';
import { access, mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { getBrainContext } from './brain.mjs';
import { codexShimDir, defaultMaxIterations, stuckDetectorMode, workerPolicy, zeroshotEnv } from './config.mjs';
import { readyPaygLanes, secretRedactor } from './connections.mjs';
import { patchSoftwareChange } from './graph.mjs';
import { appendEvent, extractTokens, extractWorkerQuota, isValidTaskId, newTaskId, resolveLedgerEnv, truncate } from './ledger.mjs';
import { captureProgram, spawnProgram } from './process.mjs';
import { readHistory } from './history.mjs';
import { estimateRunCost } from './pricing.mjs';
import { crossedFiveHourReset, parseQuota, readQuota, sampleQuota } from './quota.mjs';
import { classifyRisk, rankLanes, selectLanes } from './route.mjs';
import { buildRuntime } from './runtime.mjs';
import { resolveSetupPlan, setupArgs } from './setup.mjs';
import { classifyDiagnostic, evaluateStuck, fingerprint, parseLogDiagnostics } from './stuck.mjs';
import { resolveTestPlan, testGateArgs, writeTestBaseline } from './test-gate.mjs';

const gateProgram = ['node', fileURLToPath(new URL('../bin/zs-test-gate.mjs', import.meta.url))];
const setupProgram = ['node', fileURLToPath(new URL('../bin/zs-setup.mjs', import.meta.url))];
const harnessPrograms = { antigravity: 'agy', claude: 'claude', codex: 'codex', pi: 'pi' };

export class RunConfigError extends Error {}

export function traceContext(options = {}, env = process.env) {
  const traceId = /^[0-9a-f]{32}$/.test(options.traceId ?? '') ? options.traceId
    : (/^[0-9a-f]{32}$/.test(env?.TEAM_TRACE_ID ?? '') ? env.TEAM_TRACE_ID : randomUUID().replaceAll('-', ''));
  const parentSpanId = /^[0-9a-f]{16}$/.test(options.parentSpanId ?? '') ? options.parentSpanId
    : (/^[0-9a-f]{16}$/.test(env?.TEAM_PARENT_SPAN_ID ?? '') ? env.TEAM_PARENT_SPAN_ID : undefined);
  return { traceId, ...(parentSpanId ? { parentSpanId } : {}) };
}

export function runOptions(values) {
  const delivery = values.delivery ?? 'none';
  const { worktree = false, detach = false, 'worktree-base': worktreeBase, 'no-pr-feedback': noPrFeedback = false } = values;
  const stuckDetector = values['stuck-detector'];
  if (!['none', 'push', 'pull_request'].includes(delivery)) throw new Error('--delivery none, push veya pull_request olmalı');
  if (detach && !worktree) throw new Error('--detach için --worktree gerekli');
  if (worktreeBase !== undefined && (!worktree || !['local', 'remote'].includes(worktreeBase))) {
    throw new Error('--worktree-base local veya remote olmalı ve --worktree ile kullanılmalı');
  }
  if (noPrFeedback && delivery !== 'pull_request') throw new Error('--no-pr-feedback için --delivery pull_request gerekli');
  if (values['quota-file'] && !values['dry-run']) throw new Error('--quota-file yalnız --dry-run ile kullanılabilir');
  if (stuckDetector !== undefined && !['off', 'observe'].includes(stuckDetector)) {
    throw new Error('--stuck-detector off veya observe olmalı');
  }
  return {
    delivery, worktree, worktreeBase, noPrFeedback, detach, dryRun: values['dry-run'] ?? false,
    ...(stuckDetector !== undefined ? { stuckDetector } : {}),
  };
}

async function readHeadCommit(cwd, env) {
  try {
    const head = String(await captureProgram('git', ['--no-optional-locks', '-C', cwd, 'rev-parse', 'HEAD'], { env, timeout: 15_000 })).trim();
    return /^[0-9a-f]{40}$/.test(head) ? head : undefined;
  } catch {
    return undefined;
  }
}

async function taskCommands(task, resolvePlan = resolveTestPlan, baselinePath, env) {
  try {
    const { testCommand, testTimeout, allowNoTests = false, allowTestEdits = false, allowPolicyEdits = false, allowedPaths } = task;
    if (typeof allowNoTests !== 'boolean') throw new Error('allowNoTests boolean olmalı');
    if (typeof allowTestEdits !== 'boolean') throw new Error('allowTestEdits boolean olmalı');
    if (typeof allowPolicyEdits !== 'boolean') throw new Error('allowPolicyEdits boolean olmalı');
    testGateArgs(task);
    const testPlan = await resolvePlan(task.cwd, { command: testCommand, timeout: testTimeout });
    if (!testPlan.command && !allowNoTests) {
      throw new Error('Test komutu bulunamadı. Testi bilinçli atlamak için --allow-no-tests veya allowNoTests kullan');
    }
    if (baselinePath) await writeTestBaseline(baselinePath, testPlan);
    const baseCommit = baselinePath ? await readHeadCommit(task.cwd, env) : undefined;
    const gateCommand = [...gateProgram, ...testGateArgs({ testPlan, allowNoTests, allowTestEdits, allowPolicyEdits, testBaseline: baselinePath, allowedPaths, baseCommit })];
    const args = setupArgs(await resolveSetupPlan(task.cwd), { sourceRoot: task.cwd });
    return { testPlan, gateCommand, setupCommand: args.length ? [...setupProgram, ...args] : undefined };
  } catch (error) {
    throw new RunConfigError(error.message, { cause: error });
  }
}

export async function validateTask(task) {
  const { title, input, cwd } = task;
  if (typeof title !== 'string' || !title.trim() || typeof input !== 'string' || !input.trim() ||
      typeof cwd !== 'string' || !cwd.trim() ||
      !(await stat(cwd)).isDirectory() || !(await stat(input)).isFile()) {
    throw new Error('title boş olmamalı, cwd bir klasör ve input bir dosya olmalı');
  }
  classifyRisk(task);
  await taskCommands(task);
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
  return writeFile(path, `${redact(JSON.stringify(value, null, 2))}\n`, { flag: 'wx', flush: true });
}

export async function replaceRunJson(path, value, redact) {
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  await writeRunJson(temporaryPath, value, redact);
  await rename(temporaryPath, path);
}

export async function availableHarnesses(lanes, env, readStat = stat) {
  const windows = process.platform === 'win32';
  const variable = (name) => windows
    ? Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1]
    : env[name];
  const dirs = (variable('PATH') ?? '').split(delimiter).filter(Boolean);
  const extensions = windows ? (variable('PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  const comparable = (path) => (windows ? resolve(path).toLowerCase() : resolve(path));
  const shimDir = comparable(codexShimDir);
  const available = new Set();
  await Promise.all([...new Set(lanes.filter(({ enabled }) => enabled).map(({ harness }) => harness))].map(async (harness) => {
    const program = Object.hasOwn(harnessPrograms, harness) ? harnessPrograms[harness] : harness;
    for (const dir of dirs) {
      // The codex exit shim is not an installed Codex CLI; it must not make a codex lane look available.
      if (harness === 'codex' && comparable(dir.replace(/^"|"$/g, '')) === shimDir) continue;
      for (const extension of extensions) {
        const path = join(dir.replace(/^"|"$/g, ''), program + extension);
        try {
          if (!(await readStat(path)).isFile()) continue;
          if (!windows) await access(path, fsConstants.X_OK);
          available.add(harness);
          return;
        } catch (error) {
          if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EINVAL', 'ENAMETOOLONG'].includes(error.code)) throw error;
        }
      }
    }
  }));
  return available;
}

async function collectQuota(config, { file, redact, measure, clock }) {
  const observedAt = clock().toISOString();
  const quota = file
    ? await readFile(resolve(file), 'utf8').then(parseQuota)
    : await measure({ quotaCmd: config.quotaCmd, timeoutMs: config.quotaTimeoutMs, cacheSec: config.quotaCacheSec }).catch((error) => {
      console.error(redact(`Kota ölçümü başarısız: ${error.message}`));
      return parseQuota('');
    });
  return { quota, observedAt, collectedAt: clock().toISOString() };
}

export async function prepareRouting(config, values, {
  capture = captureProgram, env = zeroshotEnv(config), measure = readQuota,
  clock = () => new Date(), runsRoot = resolve('runs'),
  findHarnesses = availableHarnesses,
} = {}) {
  controllerArgs(config, false);
  const policy = workerPolicy(config, values['worker-policy']);
  const redact = secretRedactor(env, config.lanes);
  const [snapshot, readyPayg, history, harnesses] = await Promise.all([
    collectQuota(config, { file: values['quota-file'], redact, measure, clock }),
    readyPaygLanes(config.lanes, { env, zeroshotCmd: config.zeroshotCmd, capture }),
    readHistory(runsRoot),
    findHarnesses(config.lanes, env),
  ]);
  const routing = { env, redact, ...snapshot, now: clock(), readyPayg, history, policy, clock,
    measure: values['quota-file'] ? undefined : measure, harnesses };
  if (routing.measure && crossedFiveHourReset(snapshot)) await refreshLaunchQuota(config, routing);
  return routing;
}

function rankTask(config, task, routing) {
  return rankLanes({
    lanes: config.lanes, thresholds: config.thresholds, quota: routing.quota,
    collectedAt: routing.collectedAt, observedAt: routing.observedAt, now: routing.clock(),
    readyPayg: routing.readyPayg, history: routing.history, risk: classifyRisk(task), harnesses: routing.harnesses,
  });
}

export async function refreshLaunchQuota(config, routing, { force = false } = {}) {
  if (routing.measure && (force || !routing.quotaRefreshed) &&
      (force || +routing.clock() - Date.parse(routing.observedAt ?? routing.collectedAt) > 120_000 || crossedFiveHourReset(routing))) {
    routing.quotaRefreshed = true;
    Object.assign(routing, await collectQuota(config, routing));
  }
}

export function controllerArgs(config, detach, platform = process.platform) {
  const controller = config.controller === undefined ? 'contained' : config.controller;
  if (!['contained', 'detached'].includes(controller)) {
    throw new RunConfigError('Config controller contained veya detached olmalı');
  }
  if (platform !== 'win32') return [];
  return ['--controller', detach ? 'detached' : controller];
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

function observeRunRecord(text, observed) {
  let event;
  try {
    event = JSON.parse(text);
  } catch {
    return false;
  }
  if (!event || typeof event !== 'object') return false;
  for (const snapshot of [event, event.data, event.run, event.status, event.data?.status, event.run?.status]) {
    if (!snapshot || typeof snapshot !== 'object') continue;
    if (typeof snapshot.runId === 'string' && snapshot.runId) observed.runId ??= snapshot.runId;
    if (snapshot.terminalResult != null) observed.terminalResult = snapshot.terminalResult;
    if (snapshot.tokenUsage != null) observed.tokenUsage = snapshot.tokenUsage;
    if (snapshot.metadata?.tokenUsage != null) observed.tokenUsage = snapshot.metadata.tokenUsage;
    if (snapshot.metadata?.deliveryReceipt != null) observed.deliveryReceipt = snapshot.metadata.deliveryReceipt;
    if (snapshot.node === 'worker') {
      observed.workerRan = true;
      if (typeof snapshot.execution === 'string') observed.workerExecutions?.add(snapshot.execution);
    }
    if (Array.isArray(snapshot.activeExecutions)) {
      for (const execution of snapshot.activeExecutions) {
        if (execution?.node !== 'worker') continue;
        observed.workerRan = true;
        if (typeof execution.execution === 'string') observed.workerExecutions?.add(execution.execution);
      }
    }
    if (['acceptance', 'code'].includes(snapshot.node) &&
        ['accepted', 'rejected'].includes(snapshot.verdict ?? snapshot.signal?.verdict ?? snapshot.signals?.verdict)) {
      observed.reviewerVerdict = true;
    }
  }
  if ([event.event, event.type, event.kind].includes('terminalResult')) {
    observed.terminalResult = event.terminalResult ?? event.result ?? event.data ?? observed.terminalResult;
  }
  return true;
}

function observeRunLog(text, observed) {
  if (!observeRunRecord(text, observed)) {
    for (const line of text.split('\n')) observeRunRecord(line, observed);
  }
}

async function terminateRunTree(child, capture) {
  if (!child?.pid) return;
  try {
    if (process.platform === 'win32') {
      await capture('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { timeout: 5_000 });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    child.kill('SIGKILL');
  }
}

async function followRun(program, args, {
  env, logPath, redact, detach, submission, spawn, capture, onRunId,
  observed = { terminalResult: null, tokenUsage: null, workerExecutions: new Set() },
}) {
  const log = await open(logPath, 'a');
  let detachedOutput = '';
  let child;
  let notifiedRunId = false;
  const notifyRunId = () => {
    if (!notifiedRunId && observed.runId) {
      notifiedRunId = true;
      onRunId?.(observed.runId);
    }
  };
  try {
    // Keep the Unix run in its own process group so error cleanup can reach descendants.
    child = spawn(program, args, { env, detached: process.platform !== 'win32', stdio: ['inherit', 'pipe', 'pipe'] });
    submission.attempted = true;
    child.once('error', () => {
      if (!child.pid && !submission.runId) submission.attempted = false;
    });
    const closed = once(child, 'close');
    const stdout = async () => {
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      for await (const line of lines) {
        const record = `${redact(line)}\n`;
        await log.writeFile(record);
        if (detach) detachedOutput += record;
        else {
          observeRunRecord(record, observed);
          notifyRunId();
        }
        if (!process.stdout.write(record)) await once(process.stdout, 'drain');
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
      observeRunLog(detachedOutput, observed);
      notifyRunId();
    }
    const { runId, terminalResult, tokenUsage, deliveryReceipt, workerExecutions, workerRan, reviewerVerdict } = observed;
    submission.runId = runId;
    return {
      zeroshotExitCode: code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1),
      terminalResult,
      tokenUsage: terminalResult?.tokenUsage ?? tokenUsage,
      ...(workerRan ? { workerRan } : {}),
      ...(reviewerVerdict ? { reviewerVerdict } : {}),
      ...(terminalResult?.status === 'succeeded' && workerExecutions.size
        ? { firstPass: workerExecutions.size === 1 } : {}),
      workerTurns: workerExecutions.size,
      ...(runId ? { runId } : {}),
      ...deliveryEvidence(deliveryReceipt, terminalResult?.output),
    };
  } catch (error) {
    if (detach) observeRunLog(detachedOutput, observed);
    submission.runId = observed.runId;
    const closingTree = terminateRunTree(child, capture);
    child?.stdout?.destroy();
    child?.stderr?.destroy();
    await closingTree;
    throw error;
  } finally {
    await log.close();
  }
}

async function checkWorktree(task, capture, env) {
  const dirty = await capture('git', ['--no-optional-locks', '-C', task.cwd, 'status', '--porcelain',
    '--untracked-files=all', '--ignored=matching', '--', 'zs-kit.json', 'package.json'], { env, timeout: 15_000 });
  if (dirty.trim()) {
    throw new RunConfigError('--worktree reddedildi: zs-kit.json veya package.json commit edilmemiş değişiklik içeriyor');
  }
}

async function inputDigest(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

const sourceReason = 'kaynak depo kirlendi';
// Under the node test runner the brain is off unless a test injects one, so tests never start python.
const defaultBrain = process.execArgv.includes('--test')
  ? async () => ({ block: '', records: 0, chars: 0 })
  : getBrainContext;

// Returns null when the repository state cannot be read; callers treat that as uncertain.
async function snapshotSource(cwd, capture, env) {
  try {
    const options = { env, timeout: 15_000 };
    const [status, head, branch, diff] = await Promise.all([
      capture('git', ['--no-optional-locks', '-C', cwd, 'status', '--porcelain=v1', '-uall'], options),
      capture('git', ['--no-optional-locks', '-C', cwd, 'rev-parse', 'HEAD'], options),
      capture('git', ['--no-optional-locks', '-C', cwd, 'symbolic-ref', '-q', '--short', 'HEAD'], options).catch(() => ''),
      capture('git', ['--no-optional-locks', '-C', cwd, 'diff', '--no-ext-diff', 'HEAD'], options),
    ]);
    const sha = String(head).trim();
    if (!sha) return null;
    const entries = String(status).split(/\r?\n/).filter(Boolean);
    const diffHash = createHash('sha256').update(String(diff ?? '')).digest('hex');
    const untrackedFiles = entries.filter((e) => e.startsWith('?? ')).map((e) => e.slice(3)).slice(0, 200);
    const untrackedHashes = {};
    for (const relPath of untrackedFiles) {
      try {
        const content = await readFile(join(cwd, relPath));
        untrackedHashes[relPath] = createHash('sha256').update(content).digest('hex');
      } catch {
        untrackedHashes[relPath] = null;
      }
    }
    return { head: sha, ...(String(branch).trim() ? { branch: String(branch).trim() } : {}), entries, diffHash, untrackedHashes };
  } catch {
    return null;
  }
}

export function sourceChanges(before, after, { isAncestor, cwd, capture = captureProgram, env = process.env } = {}) {
  const beforeEntries = new Set(before.entries);
  const afterEntries = new Set(after.entries);
  const files = [...new Set([...beforeEntries, ...afterEntries])]
    .filter((entry) => beforeEntries.has(entry) !== afterEntries.has(entry))
    .map((entry) => entry.slice(3));
  const headMoved = before.head !== after.head;
  const headFile = `HEAD ${before.head.slice(0, 7)}->${after.head.slice(0, 7)}`;
  if (before.diffHash !== undefined && after.diffHash !== undefined && before.diffHash !== after.diffHash) {
    files.push('tracked diff');
  }
  const beforeUntracked = before.untrackedHashes ?? {};
  const afterUntracked = after.untrackedHashes ?? {};
  for (const relPath of new Set([...Object.keys(beforeUntracked), ...Object.keys(afterUntracked)])) {
    if (beforeUntracked[relPath] !== afterUntracked[relPath]) {
      files.push(relPath);
    }
  }
  const unique = [...new Set(files)];
  if (headMoved) {
    // Old snapshot shapes remain fail-closed; new snapshots can prove a clean fast-forward.
    if (!before.branch || before.branch !== after.branch || (!isAncestor && !cwd) || unique.length) {
      unique.push(headFile);
    } else {
      const ancestorCheck = isAncestor ?? (async (from, to) => {
        await capture('git', ['--no-optional-locks', '-C', cwd, 'merge-base', '--is-ancestor', from, to],
          { env, timeout: 15_000 });
        return true;
      });
      return Promise.resolve().then(() => ancestorCheck(before.head, after.head)).then((ancestor) =>
        ancestor ? { changed: false, headAdvanced: { from: before.head, to: after.head } }
          : { changed: true, files: [headFile] },
      ).catch(() => ({ changed: true, files: [headFile] }));
    }
  }
  return unique.length ? { changed: true, files: unique.slice(0, 50) } : { changed: false };
}

function logHeadAdvance(sourceGuard, redact = (value) => value) {
  if (sourceGuard?.headAdvanced) {
    const { from, to } = sourceGuard.headAdvanced;
    console.info(redact(`Bilgi: kaynak dalı koşu sırasında ilerledi (${from.slice(0, 7)}->${to.slice(0, 7)}); kirlenme sayılmadı.`));
  }
}

export async function checkDetachedSource(runDir, { capture = captureProgram, env = process.env } = {}) {
  const decisionPath = join(resolve(runDir), 'decision.json');
  const decision = await readFile(decisionPath, 'utf8').then(JSON.parse);
  const before = await readFile(join(resolve(runDir), 'source-before.json'), 'utf8')
    .then(JSON.parse).catch(() => null);
  const after = typeof decision.request?.cwd === 'string'
    ? await snapshotSource(decision.request.cwd, capture, env) : null;
  let sourceGuard;
  let exitCode;
  if (!before || before.unavailable || !after) {
    sourceGuard = { unavailable: true };
    exitCode = 3;
    console.error('Kaynak depo durumu alınamadı; belirsiz.');
  } else {
    sourceGuard = await sourceChanges(before, after, { cwd: decision.request.cwd, capture, env });
    exitCode = sourceGuard.changed ? 1 : 0;
    logHeadAdvance(sourceGuard);
    if (sourceGuard.changed) console.error(`${sourceReason}: ${sourceGuard.files.slice(0, 5).join(', ')}`);
  }
  await replaceRunJson(decisionPath, { ...decision, sourceGuard }, (value) => value);
  return { exitCode, sourceGuard };
}

// The worker sees the original task plus a brain block; the digest keeps using the original input file.
async function brainInput(request, runDir, { brain, capture, redact }) {
  const unused = { inputPath: request.input, brain: { used: false, records: 0, chars: 0 } };
  try {
    const original = JSON.parse((await readFile(request.input, 'utf8')).replace(/^﻿/, ''));
    if (typeof original?.task !== 'string') return unused;
    const query = Array.from(original.task).slice(0, 300).join('');
    const context = await Promise.resolve()
      .then(() => brain(query, { exec: capture, env: process.env }))
      .catch(() => undefined);
    if (!context?.block) return unused;
    const inputPath = join(runDir, 'input.json');
    await writeRunJson(inputPath, { ...original, task: `${context.block}\n\n${original.task}` }, redact);
    return { inputPath, brain: { used: true, records: context.records, chars: context.chars } };
  } catch {
    return unused;
  }
}

export async function runTask(config, task, options, routing, selection, {
  capture = captureProgram, spawn = spawnProgram, runsRoot = resolve('runs'), fetchPrices = fetch,
  fullWorkerLanes, resolvePlan, batch = false, brain = defaultBrain, readRunLogs,
} = {}) {
  const { env, redact, now } = routing;
  const { delivery, worktree, worktreeBase, noPrFeedback, detach, dryRun } = options;
  const stuckMode = stuckDetectorMode(config, options?.stuckDetector);
  const [, controller] = controllerArgs(config, detach);
  const risk = classifyRisk(task);
  const maxIterations = config.maxIterations?.[risk] ?? defaultMaxIterations[risk];
  const runDir = await createRunDir(now, '', runsRoot);
  const { testPlan, gateCommand, setupCommand } = await taskCommands(task, resolvePlan, join(runDir, 'test-baseline.json'), env);
  if (worktree) await checkWorktree(task, capture, env);
  const template = await capture(config.zeroshotCmd, ['template', 'show', 'software-change', '--delivery', delivery, '--json'], { env });
  const graph = patchSoftwareChange(JSON.parse(template), { gateCommand, delivery, setupCommand, risk, maxIterations });
  const digest = dryRun ? undefined : await inputDigest(task.input);
  if (!dryRun) {
    await refreshLaunchQuota(config, routing);
    if (routing.collectedAt !== undefined) selection = selectTaskLanes(config, task, routing, fullWorkerLanes);
    if (selection.blocked) return { ...selection, exitCode: 3 };
  }
  const runtime = buildRuntime(selection, { gateCommand, setupCommand, postmortem: config.postmortem, delivery, noPrFeedback });
  const paths = { graph: join(runDir, 'graph.json'), runtime: join(runDir, 'runtime.json') };
  const submissionKey = dryRun ? undefined : randomUUID();
  const clockNow = () => (routing.clock ? routing.clock() : now ?? new Date());
  const teamTaskId = dryRun ? undefined : (isValidTaskId(env?.TEAM_TASK_ID) ? env.TEAM_TASK_ID : newTaskId(clockNow()));
  const request = dryRun ? undefined : {
    title: task.title, input: resolve(task.input), cwd: resolve(task.cwd), controller, worktree, worktreeBase,
    inputDigest: digest, stateDir: config.zeroshotStateDir, configDir: config.zeroshotConfigDir,
    postmortem: config.postmortem,
  };
  const decision = {
    traceContext: traceContext(options, env),
    observedAt: routing.observedAt, collectedAt: routing.collectedAt ?? now.toISOString(), quota: routing.quota,
    selection, delivery, testCommand: testPlan.command, testCommandSource: testPlan.source,
    allowTestEdits: task.allowTestEdits ?? false,
    allowPolicyEdits: task.allowPolicyEdits ?? false,
    ...(task.allowedPaths !== undefined ? { allowedPaths: task.allowedPaths } : {}),
    risk, maxIterations, submissionKey, request, ...(detach ? { detached: true } : {}),
    ...(teamTaskId ? { teamTaskId } : {}),
  };
  await Promise.all([
    writeRunJson(paths.graph, graph, redact),
    writeRunJson(paths.runtime, runtime, redact),
  ]);
  await writeRunJson(join(runDir, 'decision.json'), decision, redact);
  console.error(redact(`${selection.reason}\n${runDir}`));
  if (dryRun) return { exitCode: 0, runDir };
  return submitRun(config, decision, routing, runDir, { capture, spawn, fetchPrices, runsRoot, batch, brain, stuckMode, readRunLogs });
}

export async function resumeRun(config, path, {
  capture = captureProgram, spawn = spawnProgram, fetchPrices = fetch, runsRoot = resolve('runs'), route = prepareRouting,
  readRunLogs,
} = {}) {
  const runDir = resolve(path);
  const decision = await readFile(join(runDir, 'decision.json'), 'utf8').then(JSON.parse).catch((error) => {
    throw new RunConfigError(`--resume-dir karar kaydı okunamadı: ${error.message}`, { cause: error });
  });
  const { request, submissionKey } = decision;
  if (!/^[0-9a-f-]{36}$/i.test(submissionKey ?? '') ||
      ![request?.title, request?.input, request?.cwd].every((value) => typeof value === 'string' && value.trim())) {
    throw new RunConfigError('--resume-dir kalıcı gönderim anahtarı olan bir koşu dizini gerektirir');
  }
  if (request.stateDir !== config.zeroshotStateDir || request.configDir !== config.zeroshotConfigDir) {
    throw new RunConfigError('--resume-dir için özgün Zeroshot config ve state dizinleri gerekli');
  }
  const priorObserved = { terminalResult: null, tokenUsage: null, workerExecutions: new Set() };
  if (!decision.runId || !decision.terminalResult) {
    const log = await readFile(join(runDir, 'run.jsonl'), 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    observeRunLog(log, priorObserved);
    decision.runId ||= priorObserved.runId;
    decision.terminalResult ??= priorObserved.terminalResult;
  }
  const status = decision.terminalResult?.status;
  if (status === 'succeeded' || status === 'failed' || (decision.detached && decision.runId)) {
    const exitCode = status === 'succeeded' ? 0 : status === 'failed' ? 1 : (decision.exitCode ?? 0);
    return { exitCode, runDir, runId: decision.runId };
  }
  const digest = await inputDigest(request.input).catch((error) => {
    throw new RunConfigError(`Özgün --input dosyası okunamadı: ${error.message}`, { cause: error });
  });
  if (request.inputDigest !== digest) throw new RunConfigError('Özgün --input dosyası değişmiş');
  const env = zeroshotEnv(config);
  let routing = { env, redact: secretRedactor(env, config.lanes) };
  // A persisted receipt means the original submission already happened: re-attach to it without
  // taking source snapshots, checking the worktree, or re-checking quota.
  const resumedFromReceipt = Boolean(decision.runId);
  if (resumedFromReceipt) priorObserved.runId ??= decision.runId;
  if (!decision.runId) {
    if (request.worktree) await checkWorktree(request, capture, env);
    routing = await route(config, {}, { capture, env, runsRoot });
    await refreshLaunchQuota(config, routing);
    const ranked = rankTask(config, decision, routing);
    const { worker, acceptance } = decision.selection;
    if (!ranked.workers.available.some(({ id }) => id === worker.id) ||
        !ranked.reviewers.available.some(({ id }) => id === acceptance.id)) {
      const reason = ['Özgün gönderimin şeritleri şu anda uygun değil.',
        ...ranked.workers.reasons, ...ranked.reviewers.reasons].join('\n');
      return { blocked: true, exitCode: 3, reason, runDir };
    }
  }
  return submitRun(config, decision, { env, redact: routing.redact }, runDir, {
    capture, spawn, fetchPrices, runsRoot, guardSource: !resumedFromReceipt,
    watchOnly: resumedFromReceipt, observed: resumedFromReceipt ? priorObserved : undefined,
    stuckMode: stuckDetectorMode(config), readRunLogs,
  });
}

async function submitRun(config, decision, routing, runDir, {
  capture, spawn, fetchPrices, runsRoot, batch = false, brain = defaultBrain, guardSource = true,
  watchOnly = false, observed, stuckMode = 'off', readRunLogs,
}) {
  const { env, redact } = routing;
  const { delivery, detached: detach, selection, submissionKey, request } = decision;
  const clockNow = () => (routing.clock ? routing.clock() : new Date());
  const startedAtMs = clockNow().getTime();
  const ledgerEnv = resolveLedgerEnv(env);
  const teamTaskId = isValidTaskId(decision.teamTaskId)
    ? decision.teamTaskId
    : (isValidTaskId(env?.TEAM_TASK_ID) ? env.TEAM_TASK_ID : newTaskId(clockNow()));
  const parentId = isValidTaskId(env?.TEAM_PARENT_ID) ? env.TEAM_PARENT_ID : undefined;
  const trace = decision.traceContext ?? traceContext({}, env);
  const traceId = trace.traceId;
  const spanId = randomBytes(8).toString('hex');
  const parentSpanId = trace.parentSpanId;
  const decisionPath = resolve(join(runDir, 'decision.json'));
  const workerQuota = extractWorkerQuota(routing.quota ?? decision.quota, selection?.worker);
  const cwdResolved = resolve(request.cwd);
  const project = basename(cwdResolved);
  const baseEvent = {
    trace_id: traceId, span_id: spanId, ...(parentSpanId ? { parent_span_id: parentSpanId } : {}),
    task_id: teamTaskId,
    ...(parentId ? { parent_id: parentId } : {}),
    source: 'zeroshot',
    title: truncate(redact(request.title), 120),
    ...(project ? { project } : {}),
    cwd: cwdResolved,
    ...(selection?.worker?.id ? { lane: selection.worker.id } : {}),
    ...(decision.risk ? { risk: decision.risk } : {}),
    ...(workerQuota ? { quota: workerQuota } : {}),
    result_ref: decisionPath,
    ...(submissionKey ? { idempotency_key: submissionKey } : {}),
  };

  let ledgerChain = Promise.resolve();
  let recordedDurationMs;
  let ledgerQuotaDelta;
  let workingWritten = false;
  const emitLedger = (fields) => {
    ledgerChain = ledgerChain.then(async () => {
      const res = await appendEvent({ ...baseEvent, ...fields }, { env: ledgerEnv, now: clockNow() });
      if (!res.ok && res.warning) console.error(redact(`Takım defteri uyarısı: ${res.warning}`));
    });
    return ledgerChain;
  };
  const emitWorking = (runId) => {
    if (workingWritten) return ledgerChain;
    workingWritten = true;
    return emitLedger({ state: 'working', ...(runId ? { run_id: runId } : {}) });
  };

  let brainUse = decision.brain;
  let args;
  if (watchOnly) {
    args = ['watch', decision.runId];
    await emitWorking(decision.runId);
  } else {
    const prepared = await brainInput(request, runDir, { brain, capture, redact });
    brainUse = prepared.brain;
    args = ['run', '--title', request.title, '--graph', join(runDir, 'graph.json'),
      '--runtime-config', join(runDir, 'runtime.json'), '--input', prepared.inputPath, '--cwd', request.cwd];
    if (request.controller) args.push('--controller', request.controller);
    if (request.worktree) args.push('--worktree');
    if (request.worktreeBase) args.push('--worktree-base', request.worktreeBase);
    if (detach) args.push('--detach');
    args.push('--submission-key', submissionKey);
    await emitLedger({ state: 'submitted', phase: 'queued', ...(brainUse.used ? { brain_records: brainUse.records } : {}) });
  }
  // Only worktree runs keep the worker away from the source checkout, so only they are guarded.
  const sourceGuarded = guardSource && request.worktree === true && !detach;
  const sourceBefore = sourceGuarded ? await snapshotSource(request.cwd, capture, env) : undefined;
  if (guardSource && request.worktree === true && detach) {
    const detachedBefore = await snapshotSource(request.cwd, capture, env);
    await writeFile(join(runDir, 'source-before.json'), `${JSON.stringify(detachedBefore ?? { unavailable: true }, null, 2)}\n`, 'utf8');
  }
  const runObserved = observed ?? { terminalResult: null, tokenUsage: null, workerExecutions: new Set() };
  const submission = { attempted: false, ...(watchOnly ? { runId: decision.runId } : {}) };
  let controllerReattached = false;
  let result;
  try {
    result = await followRun(config.zeroshotCmd, args, {
      env, logPath: join(runDir, 'run.jsonl'), redact, detach, submission, spawn, capture,
      onRunId: (runId) => emitWorking(runId), observed: runObserved,
    });
    result.runId ??= decision.runId;
    if (result.runId) emitWorking(result.runId);
    if (!detach && !watchOnly && result.zeroshotExitCode === 5 && result.runId && !result.terminalResult) {
      controllerReattached = true;
      console.error(redact(`Zeroshot denetleyici bağlantısı koptu; ${result.runId} koşusu izleniyor.`));
      result = await followRun(config.zeroshotCmd, ['watch', result.runId], {
        env, logPath: join(runDir, 'run.jsonl'), redact, detach: false, submission, spawn, capture,
        onRunId: (runId) => emitWorking(runId), observed: runObserved,
      });
      result.runId ??= submission.runId ?? decision.runId;
      result.controllerReattached = true;
    }
    const status = result.terminalResult?.status;
    if (detach) result.exitCode = result.zeroshotExitCode === 0 && result.runId && status !== 'failed' ? 0 : 1;
    else result.exitCode = status === 'succeeded' ? 0 : status === 'failed' ? 1 : 5;
    result.submissionUnknown = !result.runId && !result.terminalResult;
    if (!detach && result.exitCode === 5) console.error('Zeroshot koşusu tamamlanmadı.');
    if (result.submissionUnknown) console.error('Zeroshot kabul makbuzu alınamadı. Aynı anahtarla yeniden denemek için --resume-dir kullan.');
  } catch (error) {
    const runId = submission.runId ?? decision.runId;
    if (runId) emitWorking(runId);
    result = { exitCode: !detach && submission.attempted ? 5 : 1, runId,
      ...(controllerReattached ? { controllerReattached: true } : {}),
      submissionUnknown: !runId && (submission.attempted || Boolean(decision.submissionUnknown)), reason: redact(error.message) };
    console.error(redact(`Zeroshot: ${error.message}`));
  }
  if (sourceGuarded) {
    const sourceAfter = sourceBefore && await snapshotSource(request.cwd, capture, env);
    let sourceGuard;
    if (!sourceBefore || !sourceAfter) {
      sourceGuard = { unavailable: true };
      const unavailableReason = 'Kaynak depo durumu alınamadı; sonuç belirsiz (uncertain)';
      console.error(redact(unavailableReason));
      result = {
        ...result,
        exitCode: result.exitCode || 1,
        reason: unavailableReason,
        ...(result.terminalResult ? { terminalResult: { ...result.terminalResult, status: 'uncertain', reason: unavailableReason } } : {}),
      };
    } else {
      sourceGuard = await sourceChanges(sourceBefore, sourceAfter, { cwd: request.cwd, capture, env });
    }
    result = { ...result, sourceGuard };
    logHeadAdvance(sourceGuard, redact);
    if (sourceGuard.changed) {
      console.error(redact(`${sourceReason}: ${sourceGuard.files.slice(0, 5).join(', ')}`));
      result = {
        ...result,
        exitCode: 1,
        reason: sourceReason,
        ...(result.terminalResult ? { terminalResult: { ...result.terminalResult, status: 'failed', reason: sourceReason } } : {}),
      };
    }
  }
  if (!detach && !batch && result.terminalResult && routing.collectedAt !== undefined) {
    const after = await collectQuota(config, { redact, measure: routing.measure, clock: routing.clock });
    const { worker, acceptance } = selection;
    const distinctRows = worker.quotaRow !== acceptance.quotaRow;
    const quotaDelta = {
      measuredAt: after.collectedAt, scope: 'shared-provider-window',
      worker: distinctRows && worker.quotaRow && result.workerRan ? sampleQuota(routing, after, worker.quotaRow) : null,
      reviewer: distinctRows && acceptance.quotaRow && result.reviewerVerdict ? sampleQuota(routing, after, acceptance.quotaRow) : null,
    };
    const writerDelta = routing.measure && workerQuota ? sampleQuota(routing, after, workerQuota.row) : undefined;
    if (writerDelta && (Number.isFinite(writerDelta.five) || Number.isFinite(writerDelta.week))) {
      ledgerQuotaDelta = Object.fromEntries(Object.entries({ five: writerDelta.five, week: writerDelta.week }).filter(([, value]) => Number.isFinite(value)));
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
  result = { ...result, ...await estimateRunCost(selection, result.tokenUsage, runsRoot, {
    fetchPrices, postmortem: request.postmortem,
  }) };
  if (stuckMode === 'observe' && !detach && result.terminalResult) {
    try {
      const loadLogs = readRunLogs ?? (async (runId) => {
        if (!runId) throw new Error('runId yok');
        return capture(config.zeroshotCmd, ['logs', runId], { env, timeout: 15_000 });
      });
      const logText = await loadLogs(result.runId);
      const parsed = parseLogDiagnostics(logText);
      const risk = decision.risk ?? 'normal';
      const trigger = evaluateStuck(parsed, { risk });
      const diagnostics = parsed.map(({ turn, text }) => ({
        turn,
        fingerprint: fingerprint(text),
        cls: classifyDiagnostic(text),
      }));
      await replaceRunJson(join(runDir, 'stuck-state.json'), {
        mode: stuckMode,
        risk,
        diagnostics,
        trigger,
      }, redact);
      result = { ...result, stuck: trigger };
      if (trigger) {
        emitWorking(result.runId);
        emitLedger({
          state: 'working',
          phase: 'stuck_observed',
          ...(result.runId ? { run_id: result.runId } : {}),
          summary: truncate(redact(`takılma gözlendi: ${trigger.class}, tur ${trigger.turn}`), 300),
        });
      }
    } catch (error) {
      const message = truncate(redact(error?.message ?? String(error)), 200);
      result = { ...result, stuck: { error: message } };
    }
  }
  if (!detach) {
    const durationMs = Math.max(0, Math.round(clockNow().getTime() - startedAtMs));
    recordedDurationMs = durationMs;
    const duration_s = Number((durationMs / 1000).toFixed(3));
    const turns = result.workerTurns ?? 0;
    const tokens = extractTokens(result.tokenUsage);
    if (result.terminalResult?.status === 'succeeded') {
      emitWorking(result.runId);
      emitLedger({
        state: 'completed',
        ...(result.runId ? { run_id: result.runId } : {}),
        ...(tokens ? { tokens } : {}),
        duration_s,
        duration_ms: durationMs, turns, ...(ledgerQuotaDelta ? { quota_delta: ledgerQuotaDelta } : {}),
      });
    } else {
      const reason = result.sourceGuard?.changed
        ? `${sourceReason}: ${result.sourceGuard.files.slice(0, 5).join(', ')}`
        : result.terminalResult?.reason ?? result.terminalResult?.error ?? result.terminalResult?.message
          ?? result.reason ?? (result.terminalResult?.status ? `status=${result.terminalResult.status}` : `exitCode=${result.exitCode}`);
      emitLedger({
        state: 'failed',
        ...(result.runId ? { run_id: result.runId } : {}),
        ...(tokens ? { tokens } : {}),
        duration_s,
        duration_ms: durationMs, turns, ...(ledgerQuotaDelta ? { quota_delta: ledgerQuotaDelta } : {}),
        summary: truncate(redact(String(reason)), 300),
      });
    }
  }
  await ledgerChain;
  try {
    const durationMs = recordedDurationMs ?? Math.max(0, Math.round(clockNow().getTime() - startedAtMs));
    await replaceRunJson(join(runDir, 'decision.json'), { ...decision, teamTaskId,
      ...(brainUse !== undefined ? { brain: brainUse } : {}), ...result,
      metrics: { durationMs, turns: result.workerTurns ?? 0, ...(ledgerQuotaDelta ? { quotaDelta: ledgerQuotaDelta } : {}), traceId } }, redact);
  } catch (error) {
    const reason = redact(`Karar kaydı güncellenemedi: ${error.message}`);
    console.error(reason);
    return { ...result, exitCode: result.exitCode || 1, runDir, workerLane: selection.worker.id, reason };
  }
  return { ...result, runDir, workerLane: selection.worker.id };
}
