import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
import { prepareRouting, runOptions, runTask, selectTaskLanes } from '../lib/run.mjs';

const config = await readConfig(defaultConfig);
const graph = await readFile(new URL('../fixtures/software-change.none.graph.json', import.meta.url), 'utf8');
const quota = parseQuota([
  'codex: 5h=3% | weekly=51% | reset=00:14 | status=OK | wreset=2026-12-19 19:47',
  'antigravity: 5h=20% | weekly=62% | reset=09:21 | status=OK | wreset=2026-12-19 18:00',
].join('\n'));
const now = new Date(2026, 11, 13, 20);
const task = { title: 'Task', input: 'input.json', cwd: '.' };
const payg = { ...config.lanes.find(({ id }) => id === 'or-deepseek-flash'), enabled: true };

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

  const noCommand = await run();
  assert.equal(noCommand.decision.testCommandSource, 'none');
  assert.equal(noCommand.runtime.nodes.tests.command.length, 2);
  await writeFile(join(cwd, 'package.json'), JSON.stringify({ scripts: { test: 'node test.mjs' } }));
  assert.equal((await run()).decision.testCommandSource, 'package.json');
  await writeFile(join(cwd, 'zs-kit.json'), JSON.stringify({ testCommand: 'node other-test.mjs' }));
  assert.equal((await run()).decision.testCommandSource, 'zs-kit.json');

  const testCommand = 'npm --prefix web test && npm --prefix api test';
  const override = await run({ testCommand, testTimeout: '1.5' });
  assert.equal(override.decision.testCommandSource, 'cli');
  assert.deepEqual(override.runtime.nodes.tests.command, [
    ...noCommand.runtime.nodes.tests.command, '--command', testCommand, '--timeout', '1.5',
  ]);
  await assert.rejects(run({ testTimeout: 1 }), /requires --command/);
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
    { env, redact, quota, now }, selection, { capture: async () => graph, spawn, runsRoot });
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
  Object.assign(tasks[0], { testCommand: 'npm --prefix web test', testTimeout: 20 });
  const launched = [];
  const submit = async (_config, entry, options, snapshot, selection) => {
    assert.equal(snapshot, routing);
    assert.equal(options.detach, true);
    assert.equal(options.worktree, true);
    const original = tasks.find(({ title }) => title === entry.title);
    assert.equal(entry.testCommand, original.testCommand);
    assert.equal(entry.testTimeout, original.testTimeout);
    launched.push(selection.worker.id);
    return { exitCode: 0, runId: `fixture-${entry.title}` };
  };
  const result = await runBatch(config, tasks, routing, { runsRoot, submit });
  assert.deepEqual(launched, ['codex-sol', 'agy-neon']);
  const summary = JSON.parse(await readFile(result.path, 'utf8'));
  assert.deepEqual(summary.tasks.map(({ status }) => status), ['başlatıldı', 'başlatıldı', 'bekliyor']);
  assert.match(summary.tasks[2].reason, /maxParallelRuns/);
  const limited = await runBatch({ ...config, maxParallelRuns: 3 }, tasks, routing, { runsRoot, submit });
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
    measure, clock: () => clockTime, runsRoot, env: {},
  });
  const critical = { ...task, targets: ['src/session.mjs'] };
  const selection = selectTaskLanes(config, critical, routing);
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    setImmediate(() => {
      clockTime = new Date(+now + 30_000);
      const active = { status: { activeExecutions: [{ node: 'worker', execution: 'fixture-exec' }] } };
      child.stdout.end([active, active, { status: { terminalResult: { status: 'succeeded' } } }]
        .map((event) => JSON.stringify(event)).join('\n'));
      child.stderr.end();
      child.emit('close', 0, null);
    });
    return child;
  };
  const result = await runTask(config, critical, runOptions({}), routing, selection, {
    capture: async () => graph, spawn, runsRoot,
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

test('batch rechecks the single snapshot against each task launch time', async (t) => {
  const runsRoot = await tempRoot(t);
  let clockTime = now;
  let measurements = 0;
  const routing = await prepareRouting(config, {}, {
    measure: async () => { measurements++; return quota; }, clock: () => clockTime, runsRoot, env: {},
  });
  const tasks = [
    { ...task, title: 'First', risk: 'small' }, { ...task, title: 'Second', risk: 'critical' },
  ];
  const submitted = [];
  const result = await runBatch(config, tasks, routing, { runsRoot, submit: async (_config, entry) => {
    submitted.push(entry.title);
    clockTime = new Date(+now + 120_001);
    return { exitCode: 0, runId: 'fixture-first' };
  } });
  const summary = JSON.parse(await readFile(result.path, 'utf8'));
  assert.equal(measurements, 1);
  assert.deepEqual(submitted, ['First']);
  assert.equal(summary.tasks[1].status, 'bekliyor');
  assert.match(summary.tasks[1].reason, /stale-quota/);
});
