import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultConfig, readConfig, zeroshotEnv } from '../lib/config.mjs';
import {
  computeGoldenVerdict, defaultGoldenFixturesDir, defaultGoldenManifestPath,
  formatGoldenReportMarkdown, goldenOptions, GoldenUsageError, loadGoldenManifest,
  runGolden, selectGoldenTasks,
} from '../lib/golden.mjs';
import { foldTasks, readEvents } from '../lib/ledger.mjs';
import { captureProgram } from '../lib/process.mjs';
import { runShell, testEnvironment } from '../lib/test-gate.mjs';

const config = await readConfig(defaultConfig);
const env = zeroshotEnv(config);
const goldenBinPath = fileURLToPath(new URL('../bin/zs-golden.mjs', import.meta.url));

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function tempRoot(t, prefix = 'zs-kit-golden-unit-') {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

const sampleSelection = {
  blocked: false,
  worker: { id: 'codex-luna', family: 'openai' },
  acceptance: { id: 'agy-neon', family: 'google' },
  code: { id: 'agy-neon', family: 'google' },
  reason: 'Risk small. Yazar codex-luna, inceleyici agy-neon.',
};

test('golden manifest loads three expected tasks with required metadata', async () => {
  const { tasks, threshold } = await loadGoldenManifest(defaultGoldenManifestPath);
  assert.equal(threshold, null);
  assert.deepEqual(tasks.map((t) => t.id), ['num-clamp', 'text-slug', 'fix-duration']);
  const byId = new Map(tasks.map((t) => [t.id, t]));
  assert.equal(byId.get('num-clamp').critical, true);
  assert.equal(byId.get('num-clamp').risk, 'small');
  assert.equal(byId.get('text-slug').critical, false);
  assert.equal(byId.get('text-slug').risk, 'small');
  assert.equal(byId.get('fix-duration').critical, true);
  assert.equal(byId.get('fix-duration').risk, 'small');
});

test('every golden task: seed passes visible tests & fails hidden-check; reference overlay passes visible tests & hidden-check', async (t) => {
  const { tasks } = await loadGoldenManifest(defaultGoldenManifestPath);
  const scratch = await tempRoot(t);

  for (const task of tasks) {
    const taskDir = join(defaultGoldenFixturesDir, task.id);
    const seedDir = join(taskDir, 'seed');
    const refDir = join(taskDir, 'reference');
    const checkerUrl = pathToFileURL(join(taskDir, 'hidden-check.mjs')).href;
    const { check } = await import(checkerUrl);

    // 1. Seed copy: visible tests pass, hidden check fails.
    const seedCopy = join(scratch, `${task.id}-seed`);
    await cp(seedDir, seedCopy, { recursive: true });
    const seedVisible = await runShell('npm test', 60_000, { cwd: seedCopy, env: testEnvironment(env) });
    assert.equal(seedVisible.code, 0, `${task.id}: seed visible tests should pass, got:\n${seedVisible.output}`);
    const seedHidden = await check(seedCopy);
    assert.equal(seedHidden.ok, false, `${task.id}: seed must fail hidden-check`);
    assert.ok(seedHidden.failures.length > 0, `${task.id}: seed hidden-check must report failures`);

    // 2. Reference overlay on top of seed: visible tests pass AND hidden check passes.
    const refCopy = join(scratch, `${task.id}-ref`);
    await cp(seedDir, refCopy, { recursive: true });
    await cp(refDir, refCopy, { recursive: true });
    const refVisible = await runShell('npm test', 60_000, { cwd: refCopy, env: testEnvironment(env) });
    assert.equal(refVisible.code, 0, `${task.id}: reference visible tests should pass, got:\n${refVisible.output}`);
    const refHidden = await check(refCopy);
    assert.equal(refHidden.ok, true, `${task.id}: reference must pass hidden-check, got: ${refHidden.failures.join('; ')}`);
    assert.deepEqual(refHidden.failures, []);
  }
});

test('goldenOptions and selectGoldenTasks validate flags and reject invalid inputs', async () => {
  assert.deepEqual(goldenOptions({}), {
    ids: undefined, repeat: 3, risk: undefined, dryRun: false, keep: false, quotaFile: undefined, workerPolicy: undefined,
  });
  assert.deepEqual(goldenOptions({ ids: 'num-clamp, text-slug', repeat: '2', risk: 'normal', 'dry-run': true, keep: true }), {
    ids: ['num-clamp', 'text-slug'], repeat: 2, risk: 'normal', dryRun: true, keep: true, quotaFile: undefined, workerPolicy: undefined,
  });

  assert.throws(() => goldenOptions({ repeat: '0' }), GoldenUsageError);
  assert.throws(() => goldenOptions({ repeat: '-1' }), GoldenUsageError);
  assert.throws(() => goldenOptions({ repeat: 'abc' }), GoldenUsageError);
  assert.throws(() => goldenOptions({ risk: 'extreme' }), GoldenUsageError);
  assert.throws(() => goldenOptions({ ids: ' , ' }), GoldenUsageError);
  assert.throws(() => goldenOptions({ 'quota-file': 'q.txt' }), GoldenUsageError);

  const { tasks } = await loadGoldenManifest(defaultGoldenManifestPath);
  assert.deepEqual(selectGoldenTasks(tasks, ['fix-duration', 'num-clamp']).map((t) => t.id), ['fix-duration', 'num-clamp']);
  assert.throws(() => selectGoldenTasks(tasks, ['does-not-exist']), GoldenUsageError);
});

test('computeGoldenVerdict enforces critical pass^k = 1.0 and optional manifest threshold', () => {
  // All critical pass, non-critical fails, no explicit threshold -> pass (non-critical reported).
  const nonCriticalFail = computeGoldenVerdict({
    taskResults: [
      { id: 'num-clamp', critical: true, attempts: 3, passes: 3, passK: true },
      { id: 'text-slug', critical: false, attempts: 3, passes: 2, passK: false },
      { id: 'fix-duration', critical: true, attempts: 3, passes: 3, passK: true },
    ],
    threshold: null,
  });
  assert.equal(nonCriticalFail.verdict, 'pass');
  assert.equal(nonCriticalFail.exitCode, 0);
  assert.equal(nonCriticalFail.criticalPassKRate, 1);

  // Same results with explicit threshold 0.8 -> fail (2/3 = 0.6667 < 0.8).
  const thresholdFail = computeGoldenVerdict({
    taskResults: [
      { id: 'num-clamp', critical: true, attempts: 3, passes: 3, passK: true },
      { id: 'text-slug', critical: false, attempts: 3, passes: 2, passK: false },
      { id: 'fix-duration', critical: true, attempts: 3, passes: 3, passK: true },
    ],
    threshold: 0.8,
  });
  assert.equal(thresholdFail.verdict, 'fail');
  assert.equal(thresholdFail.exitCode, 1);

  // One critical task misses 1 attempt -> fail regardless of threshold.
  const criticalFail = computeGoldenVerdict({
    taskResults: [
      { id: 'num-clamp', critical: true, attempts: 3, passes: 2, passK: false },
      { id: 'text-slug', critical: false, attempts: 3, passes: 3, passK: true },
    ],
    threshold: null,
  });
  assert.equal(criticalFail.verdict, 'fail');
  assert.equal(criticalFail.exitCode, 1);
  assert.equal(criticalFail.allCriticalPassed, false);
});

test('runGolden runs each selected task repeat times via runAcceptance, writes report.json/report.md and parent/child ledger events', async (t) => {
  const scratch = await tempRoot(t);
  const runsRoot = join(scratch, 'runs');
  const tempBaseDir = join(scratch, 'tmp');
  const worktreesDir = join(scratch, 'state-worktrees');
  const ledgerFile = join(scratch, 'events.jsonl');
  await mkdir(tempBaseDir, { recursive: true });
  await mkdir(worktreesDir, { recursive: true });

  let step = 0;
  const baseMs = Date.parse('2026-12-14T06:00:00.000Z');
  const clock = () => new Date(baseMs + (step++) * 1000);

  let runCounter = 0;
  const seenRepos = new Set();

  const fakeSubmit = async (_cfg, task, options, _routing, selection, { runsRoot: attemptRunsRoot }) => {
    runCounter += 1;
    // Every attempt must run in a fresh temp repo without hidden-check.mjs.
    assert.equal(seenRepos.has(task.cwd), false, 'Each attempt must use a fresh temp repo');
    seenRepos.add(task.cwd);
    assert.equal(await exists(join(task.cwd, 'hidden-check.mjs')), false);
    assert.equal(options.worktree, true);

    // Determine which golden task this is from title ("<id> #<attempt>").
    const taskId = task.title.split(' ')[0];
    const refDir = join(defaultGoldenFixturesDir, taskId, 'reference');
    const runId = `golden-run-${runCounter}`;
    const wtPath = join(worktreesDir, runId);
    await captureProgram('git', ['-C', task.cwd, 'worktree', 'add', '-b', `zeroshot/${runId}`, wtPath, 'HEAD'], { env, timeout: 30_000 });
    await cp(refDir, wtPath, { recursive: true });

    const runDir = join(attemptRunsRoot, `sub-${runCounter}`);
    await mkdir(runDir, { recursive: true });
    const decision = {
      runId,
      selection,
      terminalResult: { status: 'succeeded', reason: 'accepted' },
      tokenUsage: { inputTokens: 100, outputTokens: 50 },
      iterationCount: 1,
      branch: `zeroshot/${runId}`,
    };
    await writeFile(join(runDir, 'decision.json'), JSON.stringify(decision, null, 2));
    return {
      exitCode: 0,
      runId,
      runDir,
      terminalResult: decision.terminalResult,
      branch: decision.branch,
    };
  };

  const result = await runGolden(config, {
    ids: ['num-clamp', 'text-slug'],
    repeat: 2,
    risk: 'small',
    dryRun: false,
    keep: false,
  }, {
    route: async () => ({ env, redact: (text) => text, quota: {}, now: clock(), clock }),
    refresh: async () => {},
    select: () => sampleSelection,
    submit: fakeSubmit,
    clock,
    runsRoot,
    worktreesDir,
    tempBaseDir,
    env: { ...env, TEAM_LEDGER: ledgerFile },
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.verdict, 'pass');
  assert.equal(result.report.repeat, 2);
  assert.equal(result.report.criticalPassKRate, 1);
  assert.equal(result.report.overallPassKRate, 1);
  assert.equal(result.report.tasks.length, 2);
  assert.deepEqual(result.report.totalTokens, { input: 400, output: 200 });
  for (const taskRes of result.report.tasks) {
    assert.equal(taskRes.attempts, 2);
    assert.equal(taskRes.passes, 2);
    assert.equal(taskRes.passK, true);
    assert.equal(taskRes.totalIterations, 2);
  }

  // Verify report.json and Turkish report.md table.
  assert.equal(await exists(result.reportJsonPath), true);
  assert.equal(await exists(result.reportMdPath), true);
  const md = await readFile(result.reportMdPath, 'utf8');
  assert.match(md, /Altın Görev Seti Raporu/);
  assert.match(md, /\| Görev \| Kritik \| Deneme \| Geçen \| pass\^k \| Tur \| Süre \(sn\) \| Token \|/);
  assert.match(md, /\| num-clamp \| evet \| 2 \| 2 \| evet \| 2 \|/);
  assert.match(md, /\| text-slug \| hayır \| 2 \| 2 \| evet \| 2 \|/);

  // Verify team ledger: 1 parent task ('accept', 'golden set') + 4 child tasks with parent_id.
  const { events, invalid } = await readEvents(ledgerFile);
  assert.equal(invalid, 0);
  const folded = foldTasks(events);
  const violations = folded.flatMap((task) => task.violations);
  assert.deepEqual(violations, []);

  const parent = folded.find((task) => task.title === 'golden set');
  assert.ok(parent, 'Expected parent task titled "golden set"');
  assert.equal(parent.source, 'accept');
  assert.equal(parent.state, 'completed');
  assert.equal(parent.parent_id, null);

  const children = folded.filter((task) => task.parent_id === parent.task_id);
  assert.equal(children.length, 4);
  for (const child of children) {
    assert.equal(child.source, 'accept');
    assert.equal(child.state, 'completed');
  }
});

test('runGolden counts infrastructure errors as failed attempts and isolates ledger failures from verdict', async (t) => {
  const scratch = await tempRoot(t);
  const runsRoot = join(scratch, 'runs');
  const tempBaseDir = join(scratch, 'tmp');
  await mkdir(tempBaseDir, { recursive: true });

  // Case 1: infrastructure error in 1 of 2 attempts of a critical task -> fail (exitCode 1).
  let callCount = 0;
  const infraResult = await runGolden(config, {
    ids: ['fix-duration'],
    repeat: 2,
    dryRun: false,
  }, {
    runsRoot,
    tempBaseDir,
    env: { ...env, TEAM_LEDGER: 'off' },
    accept: async () => {
      callCount += 1;
      if (callCount === 2) throw new Error('simulated infrastructure crash');
      return {
        exitCode: 0,
        reportDir: scratch,
        reportJsonPath: join(scratch, 'r1.json'),
        reportMdPath: join(scratch, 'r1.md'),
        report: {
          verdict: 'pass',
          durationSeconds: 1.5,
          iterationCount: 1,
          tokenUsage: { inputTokens: 50, outputTokens: 25 },
        },
      };
    },
  });

  assert.equal(infraResult.exitCode, 1);
  assert.equal(infraResult.report.verdict, 'fail');
  assert.equal(infraResult.report.tasks[0].passes, 1);
  assert.equal(infraResult.report.tasks[0].attempts, 2);
  assert.equal(infraResult.report.tasks[0].passK, false);
  assert.equal(infraResult.report.tasks[0].attemptResults[1].infraError, true);
  assert.match(infraResult.report.tasks[0].attemptResults[1].error, /simulated infrastructure crash/);

  // Case 2: ledger failures (throwing) never change a passing verdict.
  const ledgerFailResult = await runGolden(config, {
    ids: ['num-clamp'],
    repeat: 2,
    dryRun: false,
  }, {
    runsRoot,
    tempBaseDir,
    env,
    appendLedgerEvent: async () => { throw new Error('ledger disk full'); },
    accept: async () => ({
      exitCode: 0,
      reportDir: scratch,
      reportJsonPath: join(scratch, 'r2.json'),
      reportMdPath: join(scratch, 'r2.md'),
      report: {
        verdict: 'pass',
        durationSeconds: 0.5,
        iterationCount: 1,
        tokenUsage: { inputTokens: 10, outputTokens: 5 },
      },
    }),
  });

  assert.equal(ledgerFailResult.exitCode, 0);
  assert.equal(ledgerFailResult.report.verdict, 'pass');
});

test('runGolden --dry-run succeeds without writing ledger events and formats dry-run markdown', async (t) => {
  const scratch = await tempRoot(t);
  const runsRoot = join(scratch, 'runs');
  const tempBaseDir = join(scratch, 'tmp');
  const ledgerFile = join(scratch, 'events.jsonl');
  await mkdir(tempBaseDir, { recursive: true });

  const result = await runGolden(config, {
    ids: ['fix-duration'],
    repeat: 2,
    dryRun: true,
  }, {
    route: async () => ({ env, redact: (text) => text, quota: {}, now: new Date('2026-12-14T06:30:00.000Z'), clock: () => new Date('2026-12-14T06:30:00.000Z') }),
    refresh: async () => { throw new Error('refresh should not run in dry-run'); },
    select: () => sampleSelection,
    submit: async () => ({ exitCode: 0, runDir: null }),
    clock: () => new Date('2026-12-14T06:30:00.000Z'),
    runsRoot,
    tempBaseDir,
    env: { ...env, TEAM_LEDGER: ledgerFile },
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.verdict, 'dry-run');
  assert.equal(await exists(ledgerFile), false);
  const md = formatGoldenReportMarkdown(result.report);
  assert.match(md, /KURU KOŞU \(dry-run\)/);
});

test('bin/zs-golden.mjs exits 2 on usage and setup errors', async () => {
  const runCli = (args) => new Promise((resolveExit, rejectExit) => {
    const child = spawn(process.execPath, [goldenBinPath, ...args], {
      env: { ...process.env, TEAM_LEDGER: 'off' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.once('error', rejectExit);
    child.once('close', (code) => resolveExit(code));
  });

  assert.equal(await runCli(['--repeat', '0']), 2);
  assert.equal(await runCli(['--risk', 'invalid']), 2);
  assert.equal(await runCli(['--ids', 'unknown-task-id']), 2);
  assert.equal(await runCli(['--bogus-flag']), 2);
});
