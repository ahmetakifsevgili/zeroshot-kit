import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { runBatch } from '../lib/batch.mjs';
import { defaultConfig, readConfig, zeroshotEnv } from '../lib/config.mjs';
import { readyPaygLanes, secretRedactor } from '../lib/connections.mjs';
import { patchSoftwareChange } from '../lib/graph.mjs';
import { parseQuota } from '../lib/quota.mjs';
import { rankLanes, selectLanes } from '../lib/route.mjs';
import { availableHarnesses, controllerArgs, prepareRouting, refreshLaunchQuota, resumeRun, RunConfigError, runOptions, runTask, selectTaskLanes } from '../lib/run.mjs';

const config = await readConfig(defaultConfig);
const graph = await readFile(new URL('../fixtures/software-change.none.graph.json', import.meta.url), 'utf8');
const quota = parseQuota([
  'codex: 5h=3% | weekly=51% | reset=00:14 | status=OK | wreset=2026-12-19 19:47',
  'antigravity: 5h=20% | weekly=62% | reset=09:21 | status=OK | wreset=2026-12-19 18:00',
].join('\n'));
const now = new Date(2026, 11, 13, 20);
const task = { title: 'Task', input: 'fixtures/input.json', cwd: '.' };
const payg = { ...config.lanes.find(({ id }) => id === 'or-deepseek-flash'), enabled: true };
const findHarnesses = async () => new Set(['codex', 'antigravity', 'claude', 'pi']);
const fixturePlan = async () => ({ command: 'npm test', source: 'package.json' });

function fakeSpawn(output, code = 0) {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  setImmediate(() => {
    child.stdout.end(output && JSON.stringify(output));
    child.stderr.end();
    child.emit('close', code, null);
  });
  return child;
}

async function tempRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'zs-kit-launch-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('Zeroshot receives PATH additions in order and config keeps two opt-in payg workers', () => {
  const env = zeroshotEnv(config, { PATH: 'original' });
  assert.deepEqual(env.PATH.split(delimiter), [...config.extraPath, 'original']);
  const lanes = config.lanes.filter(({ billing }) => billing === 'payg');
  assert.deepEqual(lanes.map(({ id }) => id), ['or-deepseek-flash', 'or-glm-flash']);
  assert.ok(lanes.every(({ enabled }) => enabled === false));
});

test('payg probes connection metadata once for all enabled lanes missing an environment field', async () => {
  const glm = { ...config.lanes.find(({ id }) => id === 'or-glm-flash'), enabled: true };
  let calls = 0;
  const capture = async (program, args) => {
    calls++;
    assert.equal(program, config.zeroshotCmd);
    assert.deepEqual(args, ['connection', 'list']);
    return JSON.stringify([{ key: 'openrouter', kind: 'static', fields: ['OPENROUTER_API_KEY'] }]);
  };
  assert.deepEqual(await readyPaygLanes([payg, glm], { env: {}, zeroshotCmd: config.zeroshotCmd, capture }),
    new Set([payg.id, glm.id]));
  assert.deepEqual(await readyPaygLanes([payg], { env: { OPENROUTER_API_KEY: 'fixture-only' }, capture }), new Set([payg.id]));
  assert.equal(calls, 1);
  assert.equal((await readyPaygLanes([payg], { env: {}, capture: async () => '[]' })).size, 0);
});

test('detach requires a worktree and delivery graphs must retain the post-review verifier', () => {
  assert.throws(() => runOptions({ detach: true }), /--worktree/);
  assert.throws(() => runOptions({ 'quota-file': 'quota.txt' }), /--dry-run/);
  assert.throws(() => patchSoftwareChange(JSON.parse(graph), {
    gateCommand: ['node', defaultConfig], delivery: 'pull_request',
  }), /deliver must follow reviews/);
});

test('runTask records the test source and passes task overrides as literal runtime arguments', async (t) => {
  const cwd = await tempRoot(t);
  const runsRoot = await tempRoot(t);
  const ranked = rankLanes({ lanes: config.lanes, quota, now });
  const selection = selectLanes(ranked);
  const routing = { env: {}, quota, now, redact: (text) => text };
  const options = runOptions({ 'dry-run': true });
  const run = async (overrides = {}) => {
    const { runDir } = await runTask(config, { ...task, cwd, ...overrides }, options, routing, selection,
      { capture: async () => graph, runsRoot });
    const read = async (name) => JSON.parse(await readFile(join(runDir, name), 'utf8'));
    return { decision: await read('decision.json'), runtime: await read('runtime.json') };
  };

  await assert.rejects(run(), { name: 'Error', message: /Test komutu bulunamadı/ });
  const noCommand = await run({ allowNoTests: true });
  assert.equal(noCommand.decision.testCommandSource, 'none');
  assert.ok(noCommand.runtime.nodes.tests.command.includes('--allow-no-tests'));
  await writeFile(join(cwd, 'package.json'), JSON.stringify({ scripts: { test: 'node test.mjs' } }));
  const npm = await run();
  assert.equal(npm.decision.testCommandSource, 'package.json');
  assert.equal(npm.decision.testCommand, 'npm test');
  await writeFile(join(cwd, 'zs-kit.json'), JSON.stringify({ testCommand: 'node other-test.mjs' }));
  assert.equal((await run()).decision.testCommandSource, 'zs-kit.json');

  const testCommand = 'npm --prefix web test && npm --prefix api test';
  const override = await run({ testCommand, testTimeout: '1.5' });
  assert.equal(override.decision.testCommandSource, 'cli');
  assert.equal(override.decision.testCommand, testCommand);
  assert.deepEqual(override.runtime.nodes.tests.command.slice(2, 8), ['--command', testCommand, '--timeout', '1.5', '--source', 'cli']);
  const gateArgs = override.runtime.nodes.tests.command;
  assert.match(gateArgs[gateArgs.indexOf('--entry-digest') + 1], /^[a-f0-9]{64}$/u);
  await assert.rejects(run({ testTimeout: 1 }), /requires --command/);
});

test('allowTestEdits reaches the gate, decision and batch task entry', async (t) => {
  const cwd = await tempRoot(t);
  const runsRoot = await tempRoot(t);
  const routing = { env: {}, quota, now, clock: () => now, policy: config.workerPolicy, redact: (text) => text };
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
  const { runDir } = await runTask(config, { ...task, cwd, allowTestEdits: true }, runOptions({ 'dry-run': true }), routing,
    selection, { capture: async () => graph, resolvePlan: fixturePlan, runsRoot });
  const decision = JSON.parse(await readFile(join(runDir, 'decision.json'), 'utf8'));
  const runtime = JSON.parse(await readFile(join(runDir, 'runtime.json'), 'utf8'));
  assert.equal(decision.allowTestEdits, true);
  assert.ok(runtime.nodes.tests.command.includes('--allow-test-edits'));

  let submittedEntry;
  await runBatch(config, [{ ...task, cwd, allowTestEdits: true }], routing, {
    runsRoot, submit: async (_config, entry) => {
      submittedEntry = entry;
      return { exitCode: 0, runId: 'fixture-batch' };
    },
  });
  assert.equal(submittedEntry.allowTestEdits, true);
});

test('pull-request delivery keeps the graph gate and records native receipt links', async (t) => {
  const runsRoot = await tempRoot(t);
  const template = JSON.parse(graph);
  const reviewResult = template.root.children[0].body.children[1].otherwise.children[1];
  reviewResult.branches[1].node = {
    kind: 'seq', name: 'pull_request_delivery', children: [{ kind: 'verifier', name: 'deliver' }],
  };
  const env = zeroshotEnv(config, {});
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
  const capture = async (_program, args) => {
    if (args[0] === 'template') {
      assert.deepEqual(args, ['template', 'show', 'software-change', '--delivery', 'pull_request', '--json']);
      return JSON.stringify(template);
    }
    assert.deepEqual(args, ['status', 'fixture-pr-run']);
    return JSON.stringify({ metadata: { deliveryReceipt: {
      headBranch: 'feature/fixture', links: { url: 'https://example.test/pull/1' },
    } } });
  };
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    setImmediate(() => {
      child.stdout.end(JSON.stringify({ runId: 'fixture-pr-run', terminalResult: { status: 'succeeded' } }));
      child.stderr.end();
      child.emit('close', 0, null);
    });
    return child;
  };
  const result = await runTask(config, task, runOptions({ delivery: 'pull_request', 'no-pr-feedback': true }),
    { env, quota, now, redact: secretRedactor(env) }, selection, { capture, spawn, runsRoot });
  const read = async (name) => JSON.parse(await readFile(join(result.runDir, name), 'utf8'));
  const runtime = await read('runtime.json');
  const patched = await read('graph.json');
  const decision = await read('decision.json');
  assert.deepEqual(runtime.nodes.deliver, { kind: 'git_delivery', pullRequestFeedback: 'ignore' });
  const [testNode, testResult] = patched.root.children[0].body.children[1].otherwise.children;
  assert.equal(testNode.name, 'tests');
  assert.deepEqual(testResult.otherwise.children[1], reviewResult);
  assert.equal(decision.branch, 'feature/fixture');
  assert.equal(decision.pullRequestUrl, 'https://example.test/pull/1');
});

test('detached receipt persists runId while the fake API key stays out of generated files and output', async (t) => {
  const runsRoot = await tempRoot(t);
  const fakeKey = 'sk-or-v1-W2-fake-credential-test';
  const env = zeroshotEnv(config, { OPENROUTER_API_KEY: fakeKey });
  const lanes = [...config.lanes.filter(({ billing }) => billing !== 'payg'), { ...payg, maxTokens: 8192, contextWindow: 128_000 }];
  const redact = secretRedactor(env, lanes);
  const selection = selectLanes(rankLanes({ lanes, quota, now, readyPayg: new Set([payg.id]) }), { workerPolicy: 'payg-first' });
  const spawn = (program, args, spawnOptions) => {
    assert.equal(program, config.zeroshotCmd);
    assert.ok(args.includes('--worktree'));
    assert.equal(args[args.indexOf('--worktree-base') + 1], 'remote');
    assert.ok(args.includes('--detach'));
    if (process.platform === 'win32') assert.equal(args[args.indexOf('--controller') + 1], 'detached');
    assert.equal(spawnOptions.env.OPENROUTER_API_KEY, fakeKey);
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    setImmediate(() => {
      child.stdout.end(JSON.stringify({ runId: 'fixture-run-id', detail: fakeKey }, null, 2));
      child.stderr.end(`diagnostic ${fakeKey}\n`);
      child.emit('close', 0, null);
    });
    return child;
  };
  const result = await runTask(config, task, runOptions({ worktree: true, 'worktree-base': 'remote', detach: true }),
    { env, redact, quota, now }, selection, { capture: async (program) => program === 'git' ? '' : graph, spawn, runsRoot });
  const files = await Promise.all(['graph.json', 'runtime.json', 'decision.json', 'run.jsonl']
    .map((name) => readFile(join(result.runDir, name), 'utf8')));
  for (const content of files) assert.equal(content.includes(fakeKey), false);
  assert.equal(redact(`diagnostic ${fakeKey}`), 'diagnostic [REDACTED]');
  assert.match(files[3], /\[REDACTED\]/);
  const worker = JSON.parse(files[1]).nodes.worker;
  assert.deepEqual(worker.connections, { openrouter: ['OPENROUTER_API_KEY'] });
  assert.equal(worker.contextWindow, 128_000);
  assert.equal(worker.maxTokens, 8192);
  const decision = JSON.parse(files[2]);
  assert.equal(decision.runId, 'fixture-run-id');
  assert.equal(decision.quotaDelta, undefined);
  assert.equal(decision.costEstimateReason, 'token-usage-unavailable');
  assert.equal(result.exitCode, 0);
});

test('batch reuses eligible lanes, overflows to another writer and leaves excess tasks queued', async (t) => {
  const runsRoot = await tempRoot(t);
  const routing = { quota, now, clock: () => now, policy: config.workerPolicy, redact: (text) => text };
  const tasks = [1, 2, 3].map((index) => ({ ...task, title: `Task ${index}` }));
  Object.assign(tasks[0], { testCommand: 'npm --prefix web test', testTimeout: 20, allowNoTests: true });
  const launched = [];
  const submit = async (_config, entry, options, snapshot, selection) => {
    assert.equal(snapshot, routing);
    assert.equal(options.detach, true);
    assert.equal(options.worktree, true);
    const original = tasks.find(({ title }) => title === entry.title);
    assert.equal(entry.testCommand, original.testCommand);
    assert.equal(entry.testTimeout, original.testTimeout);
    assert.equal(entry.allowNoTests, original.allowNoTests);
    launched.push(selection.worker.id);
    return { exitCode: 0, runId: `fixture-${entry.title}` };
  };
  const result = await runBatch({ ...config, controller: 'detached' }, tasks, routing, { runsRoot, submit });
  assert.deepEqual(launched, ['codex-sol', 'agy-neon']);
  const summary = JSON.parse(await readFile(result.path, 'utf8'));
  assert.deepEqual(summary.tasks.map(({ status }) => status), ['başlatıldı', 'başlatıldı', 'bekliyor']);
  assert.match(summary.tasks[2].reason, /maxParallelRuns/);
  const lanes = config.lanes.filter(({ tier }) => tier === 2);
  const limited = await runBatch({ ...config, lanes, maxParallelRuns: 3, controller: 'detached' }, tasks, routing, { runsRoot, submit });
  const limitedSummary = JSON.parse(await readFile(limited.path, 'utf8'));
  assert.match(limitedSummary.tasks[2].reason, /maxParallelPerLane/);
});

test('foreground run writes risk, first-pass evidence and both quota deltas to decision.json', async (t) => {
  const runsRoot = await tempRoot(t);
  let clockTime = now;
  let measurements = 0;
  const measure = async () => {
    if (++measurements === 1) return quota;
    clockTime = new Date(+now + 60_000);
    return {
      ...quota, codex: { ...quota.codex, h5: 4, weekly: 53 },
      antigravity: { ...quota.antigravity, h5: 20.5, weekly: 63 },
    };
  };
  const routing = await prepareRouting(config, {}, {
    measure, clock: () => clockTime, runsRoot, env: {}, findHarnesses,
  });
  const critical = { ...task, targets: ['src/session.mjs'] };
  const selection = selectTaskLanes(config, critical, routing);
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    setImmediate(() => {
      clockTime = new Date(+now + 30_000);
      const active = { status: { activeExecutions: [{ node: 'worker', execution: 'fixture-exec' }] } };
      const verdict = { data: { node: 'acceptance', signal: { verdict: 'accepted' } } };
      child.stdout.end([active, active, verdict, { status: { terminalResult: { status: 'succeeded' } } }]
        .map((event) => JSON.stringify(event)).join('\n'));
      child.stderr.end();
      child.emit('close', 0, null);
    });
    return child;
  };
  const result = await runTask(config, critical, runOptions({}), routing, selection, {
    capture: async () => graph, spawn, runsRoot, resolvePlan: fixturePlan,
  });
  const decision = JSON.parse(await readFile(join(result.runDir, 'decision.json'), 'utf8'));
  assert.equal(measurements, 2);
  assert.equal(decision.risk, 'critical');
  assert.equal(decision.firstPass, true);
  assert.deepEqual(decision.quotaDelta, {
    scope: 'shared-provider-window', measuredAt: clockTime.toISOString(),
    worker: { five: 1, week: 2 }, reviewer: { five: 0.5, week: 1 },
  });
  assert.equal(decision.estimatedCostUsd, undefined);
});

test('quota deltas require worker execution and a reviewer verdict independently', async (t) => {
  const runsRoot = await tempRoot(t);
  const worker = { data: { node: 'worker' } };
  const reviewer = { node: 'code', signals: { verdict: 'rejected' } };
  const activeReviewer = { status: { activeExecutions: [{ node: 'acceptance' }] } };
  const delta = { five: 1, week: 1 };
  for (const [events, expectedWorker, expectedReviewer] of [
    [[], null, null], [[worker, activeReviewer], delta, null], [[reviewer], null, delta],
  ]) {
    let clockTime = now;
    let measurements = 0;
    const routing = await prepareRouting(config, {}, {
      measure: async () => {
        if (++measurements === 1) return quota;
        clockTime = new Date(+now + 60_000);
        return Object.fromEntries(Object.entries(quota).map(([key, row]) => [key, row.status === 'OK'
          ? { ...row, h5: row.h5 + 1, weekly: row.weekly + 1 } : row]));
      },
      clock: () => clockTime, runsRoot, env: {}, findHarnesses,
    });
    const terminal = { terminalResult: { status: 'failed', reason: events.length ? 'review_failed' : 'setup_failed' } };
    const spawn = () => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      setImmediate(() => {
        child.stdout.end([...events, terminal].map((event) => JSON.stringify(event)).join('\n'));
        child.stderr.end();
        child.emit('close', 1, null);
      });
      return child;
    };
    const result = await runTask(config, task, runOptions({}), routing, selectTaskLanes(config, task, routing), {
      capture: async () => graph, spawn, runsRoot, resolvePlan: fixturePlan,
    });
    const decision = JSON.parse(await readFile(join(result.runDir, 'decision.json'), 'utf8'));
    assert.equal(measurements, 2);
    assert.deepEqual(decision.quotaDelta.worker, expectedWorker);
    assert.deepEqual(decision.quotaDelta.reviewer, expectedReviewer);
  }
});

test('batch refreshes stale quota once and reselects against the new snapshot', async (t) => {
  const runsRoot = await tempRoot(t);
  let clockTime = now;
  let measurements = 0;
  const routing = await prepareRouting(config, {}, {
    measure: async () => ++measurements === 1 ? quota : { ...quota, codex: { ...quota.codex, h5: 65 } },
    clock: () => clockTime, runsRoot, env: {}, findHarnesses,
  });
  const tasks = [
    { ...task, title: 'First', risk: 'small' }, { ...task, title: 'Second', risk: 'critical' },
  ];
  const submitted = [];
  const result = await runBatch({ ...config, controller: 'detached' }, tasks, routing, { runsRoot, submit: async (_config, entry, _options, _snapshot, selection) => {
    submitted.push([entry.title, selection.worker.id]);
    clockTime = new Date(+now + 120_001);
    return { exitCode: 0, runId: 'fixture-first' };
  } });
  const summary = JSON.parse(await readFile(result.path, 'utf8'));
  assert.equal(measurements, 2);
  assert.deepEqual(submitted, [['First', 'codex-luna'], ['Second', 'agy-neon']]);
  assert.equal(summary.tasks[1].status, 'başlatıldı');
});

test('batch shares one refresh after timeout and clears a blocked worker lane', async (t) => {
  const runsRoot = await tempRoot(t);
  let clockTime = now;
  let measurements = 0;
  const routing = await prepareRouting(config, {}, {
    measure: async () => {
      if (++measurements === 1) return quota;
      clockTime = new Date(+clockTime + 120_001);
      throw new Error('fixture quota timeout');
    }, clock: () => clockTime, runsRoot, env: {}, findHarnesses,
  });
  const tasks = ['First', 'Second', 'Third'].map((title) => ({ ...task, title }));
  const result = await runBatch({ ...config, controller: 'detached' }, tasks, routing, {
    runsRoot, submit: async (kit, entry, options, snapshot, selection, deps) => {
      assert.equal(entry.title, 'First');
      return runTask(kit, entry, options, snapshot, selection, { ...deps,
        resolvePlan: fixturePlan,
        capture: async (program) => {
          if (program === 'git') return '';
          clockTime = new Date(+now + 120_001);
          return graph;
        }, spawn: () => assert.fail('stale quota must block submission'),
      });
    },
  });
  const summary = JSON.parse(await readFile(result.path, 'utf8'));
  assert.equal(measurements, 2);
  assert.equal(result.waiting, 3);
  assert.ok(summary.tasks.every((entry) => !Object.hasOwn(entry, 'workerLane')));
});

test('a five-hour reset during measurement refreshes once and shares the launch budget', async (t) => {
  const runsRoot = await tempRoot(t);
  let clockTime = new Date(2026, 11, 14, 0, 13, 30);
  let measurements = 0;
  const routing = await prepareRouting(config, {}, {
    measure: async () => {
      if (++measurements === 1) {
        clockTime = new Date(2026, 11, 14, 0, 14, 30);
        return quota;
      }
      return { ...quota, codex: { ...quota.codex, h5: 0, reset: null } };
    }, clock: () => clockTime, runsRoot, env: {}, findHarnesses,
  });
  assert.equal(routing.quota.codex.h5, 0);
  assert.equal(measurements, 2);
  clockTime = new Date(+clockTime + 120_001);
  await refreshLaunchQuota(config, routing);
  assert.equal(measurements, 2);
});

test('runTask rejects malformed config before template and wires setup for command or links', async (t) => {
  const cwd = await tempRoot(t);
  const runsRoot = await tempRoot(t);
  const routing = { env: {}, quota, now, redact: (value) => value };
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
  let templates = 0;
  const capture = async () => { templates++; return graph; };
  const run = (overrides = {}) => runTask(config, { ...task, cwd, ...overrides }, runOptions({ 'dry-run': true }),
    routing, selection, { capture, runsRoot });
  const settings = join(cwd, 'zs-kit.json');
  await writeFile(settings, '{broken');
  await assert.rejects(run({ testCommand: 'npm test' }), (error) => error instanceof RunConfigError && /zs-kit.json: invalid JSON/.test(error.message));
  assert.equal(templates, 0);
  for (const setup of [{ setupCommand: 'node prepare.mjs' }, { linkDirs: ['node_modules'] }]) {
    await writeFile(settings, JSON.stringify({ testCommand: 'node test.mjs', testEnv: ['FIXTURE_FLAG'], ...setup }));
    const { runDir } = await run();
    const runtime = JSON.parse(await readFile(join(runDir, 'runtime.json'), 'utf8'));
    const patched = JSON.parse(await readFile(join(runDir, 'graph.json'), 'utf8'));
    const expected = setup.setupCommand ? '--command' : '--link';
    assert.ok(runtime.nodes.setup.command.includes(expected));
    assert.ok(runtime.nodes.tests.command.includes('FIXTURE_FLAG'));
    assert.match(JSON.stringify(patched), /"name":"setup"/);
  }
});

test('worktree rejects dirty test entry files before template or submission', async (t) => {
  const runsRoot = await tempRoot(t);
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
  const routing = { env: {}, quota, now, redact: (value) => value };
  for (const status of [' M package.json', 'M  zs-kit.json', '?? zs-kit.json', '!! zs-kit.json']) {
    await assert.rejects(runTask(config, task, runOptions({ worktree: true }), routing, selection, {
      runsRoot, capture: async (program, args) => {
        assert.equal(program, 'git');
        assert.deepEqual(args.slice(-2), ['zs-kit.json', 'package.json']);
        return status;
      }, spawn: () => assert.fail('unexpected submission'),
    }), /--worktree reddedildi/);
  }
});

test('foreground exit code follows only the terminal outcome', async (t) => {
  const runsRoot = await tempRoot(t);
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
  const routing = { env: {}, quota, now, redact: (value) => value };
  for (const [status, cliCode, expected] of [['succeeded', 1, 0], ['failed', 0, 1],
    ['suspended', 0, 5], [null, 0, 5], ['future-status', 0, 5]]) {
    const result = await runTask(config, task, runOptions({}), routing, selection, {
      runsRoot, capture: async () => graph,
      spawn: () => fakeSpawn({ runId: 'fixture-run', ...(status && { terminalResult: { status } }) }, cliCode),
    });
    assert.equal(result.exitCode, expected);
  }
});

test('detached success requires a zero CLI exit, a receipt and no failed terminal outcome', async (t) => {
  const runsRoot = await tempRoot(t);
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
  const routing = { env: {}, quota, now, redact: (value) => value };
  for (const [output, code, expected] of [
    [{ runId: 'receipt' }, 0, 0], [{ runId: 'receipt' }, 5, 1],
    [{ runId: 'receipt', terminalResult: { status: 'failed' } }, 0, 1], [undefined, 0, 1],
  ]) {
    const result = await runTask(config, task, runOptions({ worktree: true, detach: true }), routing, selection, {
      runsRoot, capture: async (program) => program === 'git' ? '' : graph, spawn: () => fakeSpawn(output, code),
      resolvePlan: fixturePlan,
    });
    assert.equal(result.exitCode, expected);
  }
});

test('following a run terminates its process tree on a stream error', async (t) => {
  const runsRoot = await tempRoot(t);
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
  const routing = { env: {}, quota, now, redact: (value) => value };
  const win = process.platform === 'win32';
  const killed = [];
  if (!win) t.mock.method(process, 'kill', (...args) => killed.push(args));
  const child = Object.assign(new EventEmitter(), { pid: 12345, stdout: new PassThrough(), stderr: new PassThrough() });
  const result = await runTask(config, task, runOptions({}), routing, selection, {
    runsRoot, resolvePlan: fixturePlan, capture: async (program, args) => {
      if (program === config.zeroshotCmd) return graph;
      killed.push([program, ...args]);
      return '';
    }, spawn: (_program, _args, options) => {
      assert.equal(options.detached, !win);
      setImmediate(() => child.stdout.destroy(new Error('fixture stream error')));
      return child;
    },
  });
  assert.equal(result.exitCode, 5);
  assert.match(result.reason, /fixture stream error/);
  assert.deepEqual(killed, [win ? ['taskkill.exe', '/PID', '12345', '/T', '/F'] : [-12345, 'SIGKILL']]);
  assert.equal(child.stderr.destroyed, true);
});

test('resume recovers a detached receipt and terminal results before routing or resubmission', async (t) => {
  const runDir = await tempRoot(t);
  const decision = {
    submissionKey: '00000000-0000-4000-8000-000000000000',
    request: { title: 'Saved task', input: 'missing-input', cwd: '.',
      stateDir: config.zeroshotStateDir, configDir: config.zeroshotConfigDir },
  };
  const decline = () => assert.fail('a completed or accepted run must not be submitted again');
  for (const [overrides, log, expected] of [
    [{ detached: true }, JSON.stringify({ runId: 'logged' }, null, 2), 0],
    [{ exitCode: 5 }, '{"runId":"logged"}\n{"event":"terminalResult","data":{"status":"succeeded"}}\n{', 0],
    [{}, '{"runId":"logged"}\n{"status":{"terminalResult":{"status":"failed"}}}', 1],
    [{ runId: 'logged', terminalResult: { status: 'failed' }, exitCode: 0 }, '', 1],
  ]) {
    await writeFile(join(runDir, 'decision.json'), JSON.stringify({ ...decision, ...overrides }));
    await writeFile(join(runDir, 'run.jsonl'), log);
    const result = await resumeRun(config, runDir, { capture: decline, route: decline, spawn: decline });
    assert.deepEqual(result, { runDir, runId: 'logged', exitCode: expected });
  }
});

test('resume watches a foreground receipt from the log without resubmitting or checking worktree or quota again', async (t) => {
  const runDir = await tempRoot(t);
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
  const submissionKey = '00000000-0000-4000-8000-000000000000';
  const inputDigest = createHash('sha256').update(await readFile(task.input)).digest('hex');
  await writeFile(join(runDir, 'decision.json'), JSON.stringify({
    submissionKey, selection, delivery: 'none', request: {
      ...task, inputDigest, worktree: true, stateDir: config.zeroshotStateDir, configDir: config.zeroshotConfigDir,
    },
  }));
  await writeFile(join(runDir, 'run.jsonl'), [
    JSON.stringify({ runId: 'logged' }),
    JSON.stringify({ status: { activeExecutions: [{ node: 'worker', execution: 'exec-1' }] } }),
  ].join('\n') + '\n');
  const decline = () => assert.fail('a persisted receipt bypasses quota and worktree checks');
  const calls = [];
  const result = await resumeRun(config, runDir, {
    capture: decline, route: decline, runsRoot: runDir, spawn: (program, args) => {
      calls.push([program, args]);
      assert.equal(program, config.zeroshotCmd);
      assert.deepEqual(args, ['watch', 'logged']);
      return fakeSpawn({ terminalResult: { status: 'succeeded' } });
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(result.exitCode, 0);
  assert.equal(result.runId, 'logged');
  const updated = JSON.parse(await readFile(join(runDir, 'decision.json'), 'utf8'));
  assert.equal(updated.terminalResult?.status, 'succeeded');
  assert.equal(updated.exitCode, 0);
  assert.equal(updated.firstPass, true);
  assert.equal(updated.workerTurns, 1);
});

test('controller loss (exit 5 with runId) automatically reattaches via watch once and finishes normally', async (t) => {
  const runsRoot = await tempRoot(t);
  const ledgerPath = join(runsRoot, 'ledger.jsonl');
  const env = { ...zeroshotEnv(config, {}), TEAM_LEDGER: ledgerPath };
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
  const routing = { env, quota, now, redact: (value) => value };
  const calls = [];
  const spawn = (program, args, spawnOptions) => {
    calls.push([program, args]);
    assert.equal(program, config.zeroshotCmd);
    assert.equal(spawnOptions.env, env);
    if (calls.length === 1) {
      assert.equal(args[0], 'run');
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      setImmediate(() => {
        child.stdout.end([
          JSON.stringify({ runId: 'admitted-run-5' }),
          JSON.stringify({ status: { activeExecutions: [{ node: 'worker', execution: 'exec-1' }] } }),
        ].join('\n'));
        child.stderr.end('controller is lost\n');
        child.emit('close', 5, null);
      });
      return child;
    }
    assert.deepEqual(args, ['watch', 'admitted-run-5']);
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    setImmediate(() => {
      child.stdout.end([
        JSON.stringify({ status: { activeExecutions: [{ node: 'worker', execution: 'exec-1' }] } }),
        JSON.stringify({ data: { node: 'acceptance', signal: { verdict: 'accepted' } } }),
        JSON.stringify({ status: { terminalResult: { status: 'succeeded' } } }),
      ].join('\n'));
      child.stderr.end();
      child.emit('close', 0, null);
    });
    return child;
  };
  const result = await runTask(config, task, runOptions({}), routing, selection, {
    runsRoot, capture: async () => graph, spawn, resolvePlan: fixturePlan,
  });
  assert.equal(calls.length, 2);
  assert.equal(result.exitCode, 0);
  assert.equal(result.runId, 'admitted-run-5');
  assert.equal(result.controllerReattached, true);
  const decision = JSON.parse(await readFile(join(result.runDir, 'decision.json'), 'utf8'));
  assert.equal(decision.controllerReattached, true);
  assert.equal(decision.terminalResult?.status, 'succeeded');
  assert.equal(decision.firstPass, true);
  assert.equal(decision.workerTurns, 1);
  assert.equal(decision.exitCode, 0);
  const ledgerEvents = (await readFile(ledgerPath, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(ledgerEvents.map((e) => e.state), ['submitted', 'working', 'completed']);
  assert.equal(ledgerEvents[2].run_id, 'admitted-run-5');
});

test('controller loss auto-watch runs at most once and never resubmits if watch also exits 5', async (t) => {
  const runsRoot = await tempRoot(t);
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
  const routing = { env: {}, quota, now, redact: (value) => value };
  const calls = [];
  const spawn = (_program, args) => {
    calls.push(args);
    if (calls.length === 1) return fakeSpawn({ runId: 'still-lost-run' }, 5);
    assert.deepEqual(args, ['watch', 'still-lost-run']);
    return fakeSpawn(undefined, 5);
  };
  const result = await runTask(config, task, runOptions({}), routing, selection, {
    runsRoot, capture: async () => graph, spawn, resolvePlan: fixturePlan,
  });
  assert.equal(calls.length, 2);
  assert.equal(result.exitCode, 5);
  assert.equal(result.runId, 'still-lost-run');
  assert.equal(result.controllerReattached, true);
  const decision = JSON.parse(await readFile(join(result.runDir, 'decision.json'), 'utf8'));
  assert.equal(decision.controllerReattached, true);
  assert.equal(decision.exitCode, 5);
  assert.equal(decision.terminalResult, null);
});

test('exit 5 without an observed runId does not invoke watch', async (t) => {
  const runsRoot = await tempRoot(t);
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
  const routing = { env: {}, quota, now, redact: (value) => value };
  const calls = [];
  const spawn = (_program, args) => {
    calls.push(args);
    return fakeSpawn(undefined, 5);
  };
  const result = await runTask(config, task, runOptions({}), routing, selection, {
    runsRoot, capture: async () => graph, spawn, resolvePlan: fixturePlan,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'run');
  assert.equal(result.exitCode, 5);
  assert.equal(result.submissionUnknown, true);
  assert.equal(result.controllerReattached, undefined);
});

test('retry reuses the persisted submission key and original request after a lost receipt', async (t) => {
  const runsRoot = await tempRoot(t);
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
  const routing = { env: {}, quota, now, redact: (value) => value };
  let original;
  const first = await runTask(config, task, runOptions({ worktree: true, detach: true }), routing, selection, {
    runsRoot, capture: async (program) => program === 'git' ? '' : graph,
    spawn: (_program, args) => { original = args; return fakeSpawn(undefined, 1); },
  });
  assert.equal(first.submissionUnknown, true);
  const decision = JSON.parse(await readFile(join(first.runDir, 'decision.json'), 'utf8'));
  assert.equal(original.at(-1), decision.submissionKey);
  assert.equal(original.at(-2), '--submission-key');
  const blocked = await resumeRun(config, first.runDir, {
    capture: async () => '', route: async () => ({ ...routing, quota: {}, clock: () => now }),
    spawn: () => assert.fail('original lanes are unavailable'), runsRoot,
  });
  assert.equal(blocked.exitCode, 3);
  const retry = await resumeRun(config, first.runDir, {
    capture: async () => '',
    route: async () => ({ ...routing, clock: () => now }),
    spawn: (_program, args) => {
      assert.deepEqual(args, original);
      return fakeSpawn({ runId: 'retry-fixture' });
    }, runsRoot,
  });
  assert.equal(retry.exitCode, 0);
  assert.equal(retry.runId, 'retry-fixture');
});

test('batch reports counts and retains capacity only for accepted or uncertain submissions', async (t) => {
  const runsRoot = await tempRoot(t);
  const routing = { quota, now, clock: () => now, policy: config.workerPolicy, redact: (value) => value };
  const tasks = ['template error', 'spawn error', 'unknown receipt', 'wait'].map((title) => ({ ...task, title }));
  const seen = [];
  const result = await runBatch({ ...config, maxParallelRuns: 1, controller: 'detached' }, tasks, routing, {
    runsRoot, submit: async (kit, entry, options, snapshot, selection, deps) => {
      seen.push(selection.worker.id);
      return runTask(kit, entry, options, snapshot, selection, { ...deps,
        capture: async (program) => {
          if (program === 'git') return '';
          if (entry.title === 'template error') throw new Error('template failed');
          return graph;
        },
        spawn: () => {
          if (entry.title === 'unknown receipt') return fakeSpawn(undefined, 1);
          assert.equal(entry.title, 'spawn error');
          const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
          setImmediate(() => child.emit('error', new Error('fixture spawn ENOENT')));
          return child;
        },
      });
    },
  });
  assert.deepEqual(seen, ['codex-sol', 'codex-sol', 'codex-sol']);
  assert.deepEqual([result.started, result.waiting, result.failed, result.exitCode], [0, 1, 3, 1]);
  const blocked = await runBatch(config, tasks, { ...routing, quota: {} }, { runsRoot, submit: () => assert.fail() });
  assert.deepEqual([blocked.started, blocked.waiting, blocked.failed, blocked.exitCode], [0, 4, 0, 3]);
});

test('runTask refreshes after slow template preparation and uses the updated writer', async (t) => {
  const runsRoot = await tempRoot(t);
  let clockTime = now;
  let measurements = 0;
  const routing = await prepareRouting(config, {}, {
    measure: async () => ++measurements === 1 ? quota : { ...quota, codex: { ...quota.codex, h5: 65 } },
    clock: () => clockTime, runsRoot, env: {}, findHarnesses,
  });
  const selection = selectTaskLanes(config, task, routing);
  assert.equal(selection.worker.id, 'codex-sol');
  const result = await runTask(config, task, runOptions({ detach: true, worktree: true }), routing, selection, {
    capture: async (program) => {
      if (program === 'git') return '';
      clockTime = new Date(+now + 120_001);
      return graph;
    },
    spawn: () => fakeSpawn({ runId: 'fresh' }), runsRoot,
  });
  assert.equal(measurements, 2);
  assert.equal(result.workerLane, 'agy-neon');
});

test('Windows controller defaults to contained and detaching overrides config', () => {
  assert.deepEqual(controllerArgs({}, false, 'win32'), ['--controller', 'contained']);
  assert.deepEqual(controllerArgs({ controller: 'detached' }, false, 'win32'), ['--controller', 'detached']);
  assert.deepEqual(controllerArgs({ controller: 'contained' }, true, 'win32'), ['--controller', 'detached']);
  assert.deepEqual(controllerArgs({}, false, 'linux'), []);
  assert.throws(() => controllerArgs({ controller: 'other' }, false, 'win32'), /controller/);
});

test('routing excludes absent CLIs and uses agy from extraPath without launching it', async (t) => {
  const root = await tempRoot(t);
  const program = join(root, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  await writeFile(program, 'fixture');
  if (process.platform !== 'win32') await chmod(program, 0o755);
  const localConfig = { ...config, extraPath: [root] };
  const routing = await prepareRouting(localConfig, {}, {
    measure: async () => quota, clock: () => now, runsRoot: root, env: zeroshotEnv(localConfig, {}),
  });
  assert.deepEqual(routing.harnesses, new Set(['antigravity']));
  const selection = selectTaskLanes(config, task, routing);
  assert.equal(selection.blocked, true);
  assert.match(selection.reason, /codex-sol .*: cli-yok/);
});

test('harness discovery skips EINVAL and ENAMETOOLONG PATH entries', async (t) => {
  const root = await tempRoot(t);
  const win = process.platform === 'win32';
  const program = join(root, win ? 'agy.cmd' : 'agy');
  await writeFile(program, 'fixture');
  if (!win) await chmod(program, 0o755);
  const inspected = [];
  const harnesses = await availableHarnesses([{ harness: 'antigravity', enabled: true }], {
    PATH: ['invalid', 'overlong', root].join(delimiter), PATHEXT: '.cmd',
  }, async (path) => {
    inspected.push(path);
    if (path.startsWith('invalid')) throw Object.assign(new Error('invalid fixture path'), { code: 'EINVAL' });
    if (path.startsWith('overlong')) throw Object.assign(new Error('overlong fixture path'), { code: 'ENAMETOOLONG' });
    return { isFile: () => path === program };
  });
  assert.equal(inspected.length, 3);
  assert.deepEqual(harnesses, new Set(['antigravity']));
});
