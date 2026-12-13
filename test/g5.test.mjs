import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { runBatch } from '../lib/batch.mjs';
import { defaultConfig, defaultMaxIterations, readConfig } from '../lib/config.mjs';
import { patchSoftwareChange, reviewerScopeInstruction } from '../lib/graph.mjs';
import { parseQuota } from '../lib/quota.mjs';
import { rankLanes, selectLanes } from '../lib/route.mjs';
import { runOptions, runTask } from '../lib/run.mjs';

const config = await readConfig(defaultConfig);
const graphText = readFileSync(new URL('../fixtures/software-change.none.graph.json', import.meta.url), 'utf8');
const graph = JSON.parse(graphText);
const gateCommand = ['node', resolve('bin/zs-test-gate.mjs')];
const quota = parseQuota([
  'codex: 5h=3% | weekly=51% | reset=00:14 | status=OK | wreset=2026-12-19 19:47',
  'antigravity: 5h=20% | weekly=62% | reset=09:21 | status=OK | wreset=2026-12-19 18:00',
].join('\n'));
const now = new Date(2026, 11, 13, 20);
const task = { title: 'G5 Task', input: 'fixtures/input.json', cwd: '.' };
const fixturePlan = async () => ({ command: 'npm test', source: 'package.json' });

async function tempRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'zs-kit-g5-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('G5-1: patchSoftwareChange sets change_loop.maxIterations by risk and validates overrides', () => {
  assert.equal(patchSoftwareChange(graph, { gateCommand }).root.children[0].maxIterations, 5);
  assert.equal(patchSoftwareChange(graph, { gateCommand, risk: 'small' }).root.children[0].maxIterations, 3);
  assert.equal(patchSoftwareChange(graph, { gateCommand, risk: 'normal' }).root.children[0].maxIterations, 5);
  assert.equal(patchSoftwareChange(graph, { gateCommand, risk: 'critical' }).root.children[0].maxIterations, 8);
  assert.equal(patchSoftwareChange(graph, { gateCommand, risk: 'small', maxIterations: { small: 2 } }).root.children[0].maxIterations, 2);
  assert.equal(patchSoftwareChange(graph, { gateCommand, maxIterations: 10 }).root.children[0].maxIterations, 10);

  for (const bad of [0, 11, 2.5, '5', null, [], { normal: 0 }, { normal: 11 }]) {
    assert.throws(() => patchSoftwareChange(graph, { gateCommand, maxIterations: bad }), /maxIterations/);
  }
  assert.throws(() => patchSoftwareChange(graph, { gateCommand, risk: 'urgent' }), /risk/);
});

test('G5-1: readConfig validates maxIterations (1..10 integers) and merges defaults', async (t) => {
  assert.deepEqual(config.maxIterations, defaultMaxIterations);
  const root = await tempRoot(t);
  const writeCfg = async (name, override) => {
    const path = join(root, name);
    await writeFile(path, JSON.stringify({ ...config, ...override }));
    return path;
  };
  const partial = await readConfig(await writeCfg('partial.json', { maxIterations: { small: 2, critical: 10 } }));
  assert.deepEqual(partial.maxIterations, { small: 2, normal: 5, critical: 10 });

  for (const [index, bad] of [
    { small: 0 }, { critical: 11 }, { normal: 4.5 }, { normal: '5' }, { urgent: 3 }, [3, 5, 8], null,
  ].entries()) {
    await assert.rejects(async () => readConfig(await writeCfg(`bad-${index}.json`, { maxIterations: bad })), /maxIterations/);
  }
});

test('G5-1: runTask writes risk-based maxIterations into graph.json and decision.json', async (t) => {
  const runsRoot = await tempRoot(t);
  const routing = { env: {}, quota, now, redact: (text) => text };
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
  const customConfig = { ...config, maxIterations: { small: 2, normal: 4, critical: 9 } };

  for (const [overrides, expectedRisk, expectedIterations] of [
    [{ risk: 'small' }, 'small', 2],
    [{}, 'normal', 4],
    [{ targets: ['src/auth/login.mjs'] }, 'critical', 9],
  ]) {
    const { runDir } = await runTask(customConfig, { ...task, ...overrides }, runOptions({ 'dry-run': true }),
      routing, selection, { capture: async () => graphText, resolvePlan: fixturePlan, runsRoot });
    const decision = JSON.parse(await readFile(join(runDir, 'decision.json'), 'utf8'));
    const patched = JSON.parse(await readFile(join(runDir, 'graph.json'), 'utf8'));
    assert.equal(decision.risk, expectedRisk);
    assert.equal(decision.maxIterations, expectedIterations);
    assert.equal(patched.root.children[0].maxIterations, expectedIterations);
  }
});

test('G5-2: patchSoftwareChange appends reviewer scope guidance to acceptance and code without altering existing text', () => {
  const before = structuredClone(graph);
  const origBranches = before.root.children[0].body.children[1].otherwise.children[0].branches;
  const origAcceptance = origBranches.find(({ name }) => name === 'acceptance').instructions;
  const origCode = origBranches.find(({ name }) => name === 'code').instructions;

  const patched = patchSoftwareChange(graph, { gateCommand });
  assert.deepEqual(graph, before);

  const patchedReviews = patched.root.children[0].body.children[1].otherwise.children[1].otherwise;
  const branches = patchedReviews.children[0].branches;
  const acceptance = branches.find(({ name }) => name === 'acceptance');
  const code = branches.find(({ name }) => name === 'code');

  assert.equal(acceptance.instructions, `${origAcceptance} ${reviewerScopeInstruction}`);
  assert.equal(code.instructions, `${origCode} ${reviewerScopeInstruction}`);
  assert.ok(acceptance.instructions.includes('Defects that need hypothetical input shapes outside that scope are Advisory, not Required fixes.'));
  assert.ok(code.instructions.includes('Do not repeat a Required fix that the previous round already addressed unless the test or your reproduction still fails.'));
});

test('G5-3: contained Windows batch runs foreground parallel tasks within maxParallelRuns and maxParallelPerLane', async (t) => {
  const runsRoot = await tempRoot(t);
  const routing = { quota, now, clock: () => now, policy: config.workerPolicy, redact: (text) => text };
  const tasks = [1, 2, 3].map((index) => ({ ...task, title: `Contained ${index}` }));
  let active = 0;
  let peakActive = 0;
  let started = 0;
  const activePerLane = new Map();
  const peakPerLane = new Map();
  const releases = [];

  const submit = async (_config, entry, options, _snapshot, selection, deps) => {
    assert.equal(options.detach, false);
    assert.equal(options.worktree, true);
    assert.equal(deps.batch, true);
    const laneId = selection.worker.id;
    started++;
    active++;
    peakActive = Math.max(peakActive, active);
    const laneCount = (activePerLane.get(laneId) ?? 0) + 1;
    activePerLane.set(laneId, laneCount);
    peakPerLane.set(laneId, Math.max(peakPerLane.get(laneId) ?? 0, laneCount));

    if (started <= 2) {
      await new Promise((resolveDone) => {
        releases.push(resolveDone);
        if (releases.length === 2) {
          for (const done of releases.splice(0)) setImmediate(done);
        }
      });
    } else {
      await new Promise((resolveDone) => setImmediate(resolveDone));
    }

    active--;
    activePerLane.set(laneId, activePerLane.get(laneId) - 1);
    return { exitCode: 0, runId: `contained-${entry.title}`, workerLane: laneId };
  };

  const result = await runBatch({ ...config, controller: 'contained', maxParallelRuns: 2, maxParallelPerLane: 1 },
    tasks, routing, { runsRoot, submit, platform: 'win32' });
  const summary = JSON.parse(await readFile(result.path, 'utf8'));

  assert.equal(peakActive, 2);
  assert.ok([...peakPerLane.values()].every((count) => count <= 1));
  assert.equal(result.mode, 'contained');
  assert.equal(result.completed, 3);
  assert.equal(result.waiting, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(summary.tasks.map(({ status }) => status), ['tamamlandı', 'tamamlandı', 'tamamlandı']);
});

test('G5-3: contained Windows batch maps failed, uncertain and blocked outcomes to README exit codes', async (t) => {
  const runsRoot = await tempRoot(t);
  const routing = { quota, now, clock: () => now, policy: config.workerPolicy, redact: (text) => text };
  const two = [1, 2].map((index) => ({ ...task, title: `Case ${index}` }));

  const failed = await runBatch({ ...config, controller: 'contained' }, two, routing, {
    runsRoot, platform: 'win32',
    submit: async (_cfg, entry) => entry.title === 'Case 1'
      ? { exitCode: 0, runId: 'ok-1' }
      : { exitCode: 1, runId: 'fail-2', reason: 'failed' },
  });
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.completed, 1);
  assert.equal(failed.failed, 1);

  const uncertain = await runBatch({ ...config, controller: 'contained' }, two, routing, {
    runsRoot, platform: 'win32',
    submit: async (_cfg, entry) => entry.title === 'Case 1'
      ? { exitCode: 0, runId: 'ok-1' }
      : { exitCode: 5, runId: 'uncertain-2' },
  });
  assert.equal(uncertain.exitCode, 5);
  assert.equal(uncertain.uncertain, 1);

  const blocked = await runBatch({ ...config, controller: 'contained' }, two, { ...routing, quota: {} }, {
    runsRoot, platform: 'win32',
    submit: () => assert.fail('blocked tasks must not launch'),
  });
  assert.equal(blocked.exitCode, 3);
  assert.equal(blocked.waiting, 2);
});

test('G5-3: detached controller on Windows and non-Windows keep detached batch behavior', async (t) => {
  const runsRoot = await tempRoot(t);
  const routing = { quota, now, clock: () => now, policy: config.workerPolicy, redact: (text) => text };
  const tasks = [1, 2, 3].map((index) => ({ ...task, title: `Detached ${index}` }));

  for (const [controller, platform] of [['detached', 'win32'], ['contained', 'linux']]) {
    const seenDetach = [];
    const result = await runBatch({ ...config, controller, maxParallelRuns: 2 }, tasks, routing, {
      runsRoot, platform,
      submit: async (_cfg, entry, options) => {
        seenDetach.push(options.detach);
        return { exitCode: 0, runId: `det-${entry.title}` };
      },
    });
    const summary = JSON.parse(await readFile(result.path, 'utf8'));
    assert.deepEqual(seenDetach, [true, true]);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(summary.tasks.map(({ status }) => status), ['başlatıldı', 'başlatıldı', 'bekliyor']);
  }
});
