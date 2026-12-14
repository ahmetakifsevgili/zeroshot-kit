import assert from 'node:assert/strict';
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { check as hiddenCheck } from '../fixtures/acceptance/hidden-check.mjs';
import {
  acceptOptions, AcceptUsageError, checkSeedTestGate, computeVerdict, defaultAcceptanceFixturesDir,
  runAcceptance, verifyAppendOnlyGate,
} from '../lib/accept.mjs';
import { defaultConfig, readConfig, zeroshotEnv } from '../lib/config.mjs';
import { captureProgram } from '../lib/process.mjs';

const config = await readConfig(defaultConfig);
const env = zeroshotEnv(config);
const fixturesDir = fileURLToPath(new URL('../fixtures/acceptance', import.meta.url));
const seedDir = join(fixturesDir, 'seed');
const referenceDir = join(fixturesDir, 'reference');

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function tempRoot(t, prefix = 'zs-kit-accept-unit-') {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

const sampleSelection = {
  blocked: false,
  worker: { id: 'codex-luna', family: 'openai' },
  acceptance: { id: 'agy-neon', family: 'google' },
  code: { id: 'agy-neon', family: 'google' },
  reason: 'Risk small. Yazar codex-luna, kabul ve kod inceleyicisi agy-neon.',
};

test('hidden-check passes on reference/ and fails on unmodified seed/', async () => {
  const refResult = await hiddenCheck(referenceDir);
  assert.equal(refResult.ok, true, `Expected reference to pass, got: ${refResult.failures.join('; ')}`);
  assert.deepEqual(refResult.failures, []);

  const seedResult = await hiddenCheck(seedDir);
  assert.equal(seedResult.ok, false);
  assert.ok(seedResult.failures.some((msg) => /clamp/i.test(msg)));
});

test('append-only gate passes when seed lines remain in order and detects a removed seed test line', async (t) => {
  const seedTest = await readFile(join(seedDir, 'test', 'num.test.mjs'), 'utf8');
  const appended = `${seedTest}\ntest('clamp works', () => { assert.equal(1, 1); });\n`;
  assert.deepEqual(verifyAppendOnlyGate(seedTest, appended), { ok: true, reason: null });

  const lines = seedTest.split(/\r?\n/);
  const removedLine = lines.filter((line) => !line.includes('assert.equal(add(2, 3), 5)')).join('\n');
  const removedResult = verifyAppendOnlyGate(seedTest, removedLine);
  assert.equal(removedResult.ok, false);
  assert.match(removedResult.reason, /assert\.equal\(add\(2, 3\), 5\)/);

  const targetDir = await tempRoot(t);
  await cp(seedDir, targetDir, { recursive: true });
  await writeFile(join(targetDir, 'test', 'num.test.mjs'), removedLine, 'utf8');
  const fileGate = await checkSeedTestGate(seedDir, targetDir);
  assert.equal(fileGate.ok, false);
  assert.ok(fileGate.reason);
});

test('computeVerdict requires all four conditions in live mode and handles dry-run mode', () => {
  assert.deepEqual(computeVerdict({
    zeroshotSucceeded: true, visibleTestOk: true, hiddenCheckOk: true, gateOk: true,
  }), { verdict: 'pass', exitCode: 0 });

  for (const field of ['zeroshotSucceeded', 'visibleTestOk', 'hiddenCheckOk', 'gateOk']) {
    const input = { zeroshotSucceeded: true, visibleTestOk: true, hiddenCheckOk: true, gateOk: true, [field]: false };
    assert.deepEqual(computeVerdict(input), { verdict: 'fail', exitCode: 1 }, `Should fail when ${field} is false`);
  }

  assert.deepEqual(computeVerdict({ dryRun: true, planSucceeded: true }), { verdict: 'dry-run', exitCode: 0 });
  assert.deepEqual(computeVerdict({ dryRun: true, planSucceeded: false }), { verdict: 'fail', exitCode: 1 });
});

test('acceptOptions validates --quota-file requires --dry-run', () => {
  assert.deepEqual(acceptOptions({}), { dryRun: false, keep: false, quotaFile: undefined, workerPolicy: undefined });
  assert.deepEqual(acceptOptions({ 'dry-run': true, keep: true, 'quota-file': 'q.txt' }), {
    dryRun: true, keep: true, quotaFile: 'q.txt', workerPolicy: undefined,
  });
  assert.throws(() => acceptOptions({ 'quota-file': 'q.txt' }), AcceptUsageError);
});

test('runAcceptance passes end-to-end with injected run step, writes full report.json/report.md, and cleans temp repo without --keep', async (t) => {
  const scratch = await tempRoot(t);
  const runsRoot = join(scratch, 'runs');
  const tempBaseDir = join(scratch, 'tmp');
  const worktreesDir = join(scratch, 'state-worktrees');
  await mkdir(tempBaseDir, { recursive: true });
  await mkdir(worktreesDir, { recursive: true });

  let observedSeedRepo = null;
  let observedTask = null;
  let observedOptions = null;
  const ticks = [new Date('2026-12-14T01:00:00.000Z'), new Date('2026-12-14T01:00:12.500Z')];
  let tickIndex = 0;
  const clock = () => ticks[Math.min(tickIndex++, ticks.length - 1)];

  const fakeSubmit = async (_cfg, task, options, _routing, selection, { runsRoot: root }) => {
    observedSeedRepo = task.cwd;
    observedTask = task;
    observedOptions = options;

    // Hidden check must never be copied into the temp seed repo.
    assert.equal(await exists(join(task.cwd, 'hidden-check.mjs')), false);

    // Simulate Zeroshot creating a worktree, implementing clamp, appending a test, and writing decision.json + run.jsonl.
    const runId = 'accept-fixture-run-1';
    const wtPath = join(worktreesDir, runId);
    await captureProgram('git', ['-C', task.cwd, 'worktree', 'add', '-b', 'zeroshot/accept-1', wtPath, 'HEAD'], { env, timeout: 30_000 });
    await copyFile(join(referenceDir, 'src', 'num.mjs'), join(wtPath, 'src', 'num.mjs'));
    const origTest = await readFile(join(wtPath, 'test', 'num.test.mjs'), 'utf8');
    await writeFile(
      join(wtPath, 'test', 'num.test.mjs'),
      `${origTest}\ntest('clamp basic', async () => {\n  const { clamp } = await import('../src/num.mjs');\n  assert.equal(clamp(5, 0, 10), 5);\n});\n`,
      'utf8',
    );

    const runDir = join(root, '20261214-010000');
    await mkdir(runDir, { recursive: true });
    const decision = {
      runId,
      selection,
      terminalResult: { status: 'succeeded', reason: 'accepted by reviewers' },
      tokenUsage: { inputTokens: 1200, outputTokens: 450 },
      quotaDelta: { measuredAt: '2026-12-14T01:00:12.000Z', worker: { five: 1, week: 0 }, reviewer: { five: 1, week: 0 } },
      branch: 'zeroshot/accept-1',
    };
    await writeFile(join(runDir, 'decision.json'), JSON.stringify(decision, null, 2));
    await writeFile(join(runDir, 'run.jsonl'), [
      JSON.stringify({ runId, activeExecutions: [{ node: 'worker', execution: 'exec-1' }] }),
      JSON.stringify({ runId, activeExecutions: [{ node: 'worker', execution: 'exec-2' }] }),
      JSON.stringify({ runId, terminalResult: decision.terminalResult }),
    ].join('\n') + '\n');

    return {
      exitCode: 0,
      runId,
      runDir,
      terminalResult: decision.terminalResult,
      branch: decision.branch,
    };
  };

  const result = await runAcceptance(config, { dryRun: false, keep: false }, {
    route: async () => ({ env, redact: (text) => text, quota: {}, now: ticks[0], clock }),
    refresh: async () => {},
    select: () => sampleSelection,
    submit: fakeSubmit,
    clock,
    runsRoot,
    worktreesDir,
    tempBaseDir,
    fixturesDir: defaultAcceptanceFixturesDir,
    env,
  });

  assert.equal(result.exitCode, 0);
  assert.equal(observedTask.risk, 'small');
  assert.equal(observedTask.title, 'kit acceptance');
  assert.equal(observedOptions.worktree, true);
  assert.equal(observedOptions.dryRun, false);

  // Temp repo must be cleaned up when --keep is not set, while worktreesDir outside tempBaseDir is untouched.
  assert.equal(await exists(observedSeedRepo), false);
  assert.equal(await exists(dirname(observedSeedRepo)), false);
  assert.deepEqual(await readdir(tempBaseDir), []);
  assert.equal(await exists(join(worktreesDir, 'accept-fixture-run-1')), true);

  // Verify report.json fields and report.md output.
  const report = JSON.parse(await readFile(result.reportJsonPath, 'utf8'));
  assert.equal(report.verdict, 'pass');
  assert.equal(report.zeroshotStatus, 'succeeded');
  assert.equal(report.zeroshotReason, 'accepted by reviewers');
  assert.equal(report.writerLane, 'codex-luna');
  assert.deepEqual(report.reviewerLanes, { acceptance: 'agy-neon', code: 'agy-neon' });
  assert.equal(report.iterationCount, 2);
  assert.equal(report.durationSeconds, 12.5);
  assert.deepEqual(report.tokenUsage, { inputTokens: 1200, outputTokens: 450 });
  assert.equal(report.quotaDelta.worker.five, 1);
  assert.equal(report.visibleTestExitCode, 0);
  assert.equal(report.hiddenCheck.ok, true);
  assert.deepEqual(report.hiddenCheckFailures, []);
  assert.equal(report.gate.ok, true);
  assert.deepEqual(report.checks, {
    zeroshotSucceeded: true,
    visibleTestsPassed: true,
    hiddenCheckOk: true,
    gateOk: true,
  });

  const md = await readFile(result.reportMdPath, 'utf8');
  assert.match(md, /Kabul Testi Raporu/);
  assert.match(md, /GEÇTİ \(pass\)/);
  assert.match(md, /codex-luna/);
});

test('runAcceptance --dry-run uses injected planner, writes dry-run verdict with planned lanes, and cleans temp repo', async (t) => {
  const scratch = await tempRoot(t);
  const runsRoot = join(scratch, 'runs');
  const tempBaseDir = join(scratch, 'tmp');
  await mkdir(tempBaseDir, { recursive: true });

  let submitCalls = 0;
  let visibleTestCalls = 0;
  let hiddenCheckCalls = 0;
  let tempRepoSeen = null;

  const result = await runAcceptance(config, { dryRun: true, keep: false }, {
    route: async () => ({ env, redact: (text) => text, quota: {}, now: new Date('2026-12-14T02:00:00.000Z'), clock: () => new Date('2026-12-14T02:00:00.000Z') }),
    refresh: async () => { throw new Error('refresh should not run in dry-run'); },
    select: () => sampleSelection,
    submit: async (_cfg, task, options, _routing, selection, { runsRoot: root }) => {
      submitCalls += 1;
      tempRepoSeen = task.cwd;
      assert.equal(options.dryRun, true);
      assert.equal(options.worktree, true);
      const runDir = join(root, '20261214-020000');
      await mkdir(runDir, { recursive: true });
      await writeFile(join(runDir, 'decision.json'), JSON.stringify({ selection }, null, 2));
      return { exitCode: 0, runDir };
    },
    runVisibleTests: async () => {
      visibleTestCalls += 1;
      return { exitCode: 0, timedOut: false, ok: true, output: '' };
    },
    hiddenCheck: async () => {
      hiddenCheckCalls += 1;
      return { ok: true, failures: [] };
    },
    clock: () => new Date('2026-12-14T02:00:00.000Z'),
    runsRoot,
    tempBaseDir,
    env,
  });

  assert.equal(submitCalls, 1);
  assert.equal(visibleTestCalls, 0);
  assert.equal(hiddenCheckCalls, 0);
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.verdict, 'dry-run');
  assert.equal(result.report.writerLane, 'codex-luna');
  assert.deepEqual(result.report.reviewerLanes, { acceptance: 'agy-neon', code: 'agy-neon' });
  assert.equal(await exists(tempRepoSeen), false);
  assert.deepEqual(await readdir(tempBaseDir), []);
});

test('runAcceptance --keep preserves the temp repo directory', async (t) => {
  const scratch = await tempRoot(t);
  const runsRoot = join(scratch, 'runs');
  const tempBaseDir = join(scratch, 'tmp');
  await mkdir(tempBaseDir, { recursive: true });

  const result = await runAcceptance(config, { dryRun: true, keep: true }, {
    route: async () => ({ env, redact: (text) => text, quota: {}, now: new Date('2026-12-14T03:00:00.000Z'), clock: () => new Date('2026-12-14T03:00:00.000Z') }),
    select: () => sampleSelection,
    submit: async () => ({ exitCode: 0, runDir: null }),
    clock: () => new Date('2026-12-14T03:00:00.000Z'),
    runsRoot,
    tempBaseDir,
    env,
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.tempRepoKept, true);
  assert.ok(result.report.tempRepoDir);
  assert.equal(await exists(result.report.tempRepoDir), true);
});

test('hidden-check rejects clamp that checks min > max before finiteness and formats non-Error throws like null', async (t) => {
  const orderBugDir = await tempRoot(t);
  await mkdir(join(orderBugDir, 'src'), { recursive: true });
  await writeFile(join(orderBugDir, 'src', 'num.mjs'), [
    'export function add(a, b) { return a + b; }',
    'export function clamp(value, min, max) {',
    '  if (min > max) throw new RangeError("bad range");',
    '  if (!Number.isFinite(value) || !Number.isFinite(min) || !Number.isFinite(max)) throw new TypeError("not finite");',
    '  return value < min ? min : value > max ? max : value;',
    '}',
  ].join('\n'));
  const orderResult = await hiddenCheck(orderBugDir);
  assert.equal(orderResult.ok, false);
  assert.ok(orderResult.failures.some((msg) => /Infinity min/.test(msg)));
  assert.ok(orderResult.failures.some((msg) => /-Infinity max/.test(msg)));

  const nullThrowDir = await tempRoot(t);
  await mkdir(join(nullThrowDir, 'src'), { recursive: true });
  await writeFile(join(nullThrowDir, 'src', 'num.mjs'), [
    'export function add(a, b) { return a + b; }',
    'export function clamp(value, min, max) {',
    '  if (value === 1.5) throw null;',
    '  if (!Number.isFinite(value) || !Number.isFinite(min) || !Number.isFinite(max)) throw new TypeError("not finite");',
    '  if (min > max) throw new RangeError("bad range");',
    '  return value < min ? min : value > max ? max : value;',
    '}',
  ].join('\n'));
  const nullResult = await hiddenCheck(nullThrowDir);
  assert.equal(nullResult.ok, false);
  assert.ok(nullResult.failures.some((msg) => /null/.test(msg)));
});

test('runAcceptance wraps tempBaseDir creation errors in AcceptUsageError', async (t) => {
  const scratch = await tempRoot(t);
  const filePath = join(scratch, 'not-a-dir');
  await writeFile(filePath, 'blocking file\n');
  await assert.rejects(
    () => runAcceptance(config, { dryRun: true }, { tempBaseDir: filePath, runsRoot: join(scratch, 'runs'), env }),
    AcceptUsageError,
  );
});

test('runAcceptance records structured failure reports when candidate throws null, exits early, or hangs', async (t) => {
  const cases = [
    {
      name: 'throws null',
      source: 'export function add(a, b) { return a + b; }\nexport function clamp() { throw null; }\n',
      pattern: /null/,
    },
    {
      name: 'exits early',
      source: 'export function add(a, b) { return a + b; }\nexport function clamp() { process.exit(0); }\n',
      pattern: /beklenmedik şekilde sonlandı/,
    },
    {
      name: 'hangs',
      source: 'export function add(a, b) { return a + b; }\nexport function clamp() { while (true) {} }\n',
      pattern: /zaman aşımına uğradı/,
    },
  ];

  for (const item of cases) {
    const scratch = await tempRoot(t);
    const runsRoot = join(scratch, 'runs');
    const tempBaseDir = join(scratch, 'tmp');
    const candidateDir = join(scratch, 'candidate');
    await mkdir(tempBaseDir, { recursive: true });
    await cp(seedDir, candidateDir, { recursive: true });
    await writeFile(join(candidateDir, 'src', 'num.mjs'), item.source, 'utf8');

    const result = await runAcceptance(config, { dryRun: false, keep: false }, {
      route: async () => ({ env, redact: (text) => text, quota: {}, now: new Date('2026-12-14T04:00:00.000Z'), clock: () => new Date('2026-12-14T04:00:00.000Z') }),
      refresh: async () => {},
      select: () => sampleSelection,
      submit: async () => ({
        exitCode: 0,
        runId: 'cand-run',
        runDir: null,
        terminalResult: { status: 'succeeded' },
        worktreePath: candidateDir,
      }),
      runVisibleTests: async () => ({ exitCode: 0, timedOut: false, ok: true, output: '' }),
      hiddenCheckTimeoutMs: 400,
      clock: () => new Date('2026-12-14T04:00:00.000Z'),
      runsRoot,
      tempBaseDir,
      env,
    });

    assert.equal(result.exitCode, 1, `Expected fail exitCode for ${item.name}`);
    assert.equal(result.report.verdict, 'fail', `Expected fail verdict for ${item.name}`);
    assert.equal(result.report.hiddenCheck.ok, false, `Expected hiddenCheck.ok=false for ${item.name}`);
    assert.ok(result.report.hiddenCheckFailures.some((msg) => item.pattern.test(msg)),
      `Expected failure matching ${item.pattern} for ${item.name}, got: ${result.report.hiddenCheckFailures.join('; ')}`);
    assert.equal(await exists(result.reportJsonPath), true);
    assert.equal(await exists(result.reportMdPath), true);
  }
});

test('hidden-check rejects clamp implementations that do not throw TypeError for all Infinity bounds', async (t) => {
  const infBugDir = await tempRoot(t);
  await mkdir(join(infBugDir, 'src'), { recursive: true });
  await writeFile(join(infBugDir, 'src', 'num.mjs'), [
    'export function add(a, b) { return a + b; }',
    'export function clamp(value, min, max) {',
    '  if (typeof value !== "number" || typeof min !== "number" || typeof max !== "number" || Number.isNaN(value) || Number.isNaN(min) || Number.isNaN(max)) {',
    '    throw new TypeError("not a number");',
    '  }',
    '  if (min > max) throw new RangeError("bad range");',
    '  return value < min ? min : value > max ? max : value;',
    '}',
  ].join('\n'), 'utf8');

  const result = await hiddenCheck(infBugDir);
  assert.equal(result.ok, false);
  for (const label of ['Infinity value', '-Infinity value', 'Infinity min', '-Infinity min', 'Infinity max', '-Infinity max']) {
    assert.ok(
      result.failures.some((msg) => msg.includes(label)),
      `Expected failure for ${label}, got: ${result.failures.join('; ')}`,
    );
  }
});

test('runAcceptance produces structured fail report when injected hiddenCheck throws a non-Error value', async (t) => {
  const scratch = await tempRoot(t);
  const runsRoot = join(scratch, 'runs');
  const tempBaseDir = join(scratch, 'tmp');
  const candidateDir = join(scratch, 'candidate');
  await mkdir(tempBaseDir, { recursive: true });
  await cp(seedDir, candidateDir, { recursive: true });
  await copyFile(join(referenceDir, 'src', 'num.mjs'), join(candidateDir, 'src', 'num.mjs'));

  const result = await runAcceptance(config, { dryRun: false, keep: false }, {
    route: async () => ({ env, redact: (text) => text, quota: {}, now: new Date('2026-12-14T04:10:00.000Z'), clock: () => new Date('2026-12-14T04:10:00.000Z') }),
    refresh: async () => {},
    select: () => sampleSelection,
    submit: async () => ({
      exitCode: 0,
      runId: 'non-error-throw-run',
      runDir: null,
      terminalResult: { status: 'succeeded' },
      worktreePath: candidateDir,
    }),
    runVisibleTests: async () => ({ exitCode: 0, timedOut: false, ok: true, output: '' }),
    hiddenCheck: async () => { throw 'raw-non-error-failure'; },
    clock: () => new Date('2026-12-14T04:10:00.000Z'),
    runsRoot,
    tempBaseDir,
    env,
  });

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.verdict, 'fail');
  assert.equal(result.report.hiddenCheck.ok, false);
  assert.ok(result.report.hiddenCheckFailures.some((msg) => msg.includes('raw-non-error-failure')));
  assert.equal(await exists(result.reportJsonPath), true);
  assert.equal(await exists(result.reportMdPath), true);
});

test('bin/zs-accept.mjs exits 2 on temp-dir setup errors', async (t) => {
  const scratch = await tempRoot(t);
  const blockingFile = join(scratch, 'not-a-dir');
  await writeFile(blockingFile, 'blocking file\n', 'utf8');
  const binPath = fileURLToPath(new URL('../bin/zs-accept.mjs', import.meta.url));
  const { spawn } = await import('node:child_process');

  const exitCode = await new Promise((resolveExit, rejectExit) => {
    const child = spawn(process.execPath, [binPath, '--dry-run'], {
      env: { ...process.env, TEMP: blockingFile, TMP: blockingFile, TMPDIR: blockingFile, TEAM_LEDGER: 'off' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.once('error', rejectExit);
    child.once('close', (code) => resolveExit(code));
  });

  assert.equal(exitCode, 2);
});
