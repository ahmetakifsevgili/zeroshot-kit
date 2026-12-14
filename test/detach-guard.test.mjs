import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PassThrough } from 'node:stream';
import { runWithEscalation } from '../lib/escalate.mjs';
import { checkDetachedSource, runOptions, runTask } from '../lib/run.mjs';
import { defaultConfig, readConfig } from '../lib/config.mjs';
import { parseQuota } from '../lib/quota.mjs';
import { rankLanes, selectLanes } from '../lib/route.mjs';

const config = await readConfig(defaultConfig);
const graph = await readFile(new URL('../fixtures/software-change.none.graph.json', import.meta.url), 'utf8');
const quota = parseQuota([
  'codex: 5h=3% | weekly=51% | reset=00:14 | status=OK | wreset=2026-12-19 19:47',
  'antigravity: 5h=20% | weekly=62% | reset=09:21 | status=OK | wreset=2026-12-19 18:00',
].join('\n'));
const now = new Date(2026, 11, 13, 20);
const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
const routing = { env: {}, quota, redact: (value) => value, now, clock: () => now };
const plan = async () => ({ command: 'npm test', source: 'package.json' });
const spawn = (_program, _args, options) => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), pid: 123, kill() {} });
  setImmediate(() => {
    child.stdout.end(options.detached ? JSON.stringify({ runId: 'detached-run' }) : JSON.stringify({ runId: 'foreground-run', terminalResult: { status: 'succeeded' } }));
    child.stderr.end(); child.emit('close', 0, null);
  });
  return child;
};

async function root(t) {
  const dir = await mkdtemp(join(tmpdir(), 'zs-detach-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function captureFor(state) {
  return async (program, args) => program !== 'git' ? graph : args.includes('rev-parse') ? state.head
    : args.includes('--porcelain=v1') ? state.status : state.diff ?? '';
}

test('detached worktree persists source snapshot; foreground worktree does not', async (t) => {
  const runsRoot = await root(t); const cwd = await root(t); const input = join(await root(t), 'input.json');
  await writeFile(input, '{"task":"work"}');
  const state = { head: 'a'.repeat(40), status: '', diff: '' };
  const common = { runsRoot, resolvePlan: plan, brain: async () => ({ block: '', records: 0, chars: 0 }), capture: captureFor(state), spawn };
  const detached = await runTask(config, { title: 'Task', input, cwd }, runOptions({ worktree: true, detach: true }), routing, selection, common);
  assert.deepEqual(JSON.parse(await readFile(join(detached.runDir, 'source-before.json'))), {
    head: state.head, entries: [], diffHash: createHashEmpty, untrackedHashes: {},
  });
  const foreground = await runTask(config, { title: 'Task', input, cwd }, runOptions({ worktree: true }), routing, selection, {
    ...common,
  });
  await assert.rejects(readFile(join(foreground.runDir, 'source-before.json')));
});

const createHashEmpty = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

test('checkDetachedSource records clean and changed results; unavailable returns 3', async (t) => {
  const dir = await root(t); const cwd = await root(t); const decisionPath = join(dir, 'decision.json');
  const before = { head: 'a'.repeat(40), entries: [], diffHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', untrackedHashes: {} };
  await writeFile(join(dir, 'source-before.json'), JSON.stringify(before));
  await writeFile(decisionPath, JSON.stringify({ request: { cwd }, retained: true }));
  const state = { head: before.head, status: '', diff: '' };
  assert.equal((await checkDetachedSource(dir, { capture: captureFor(state) })).exitCode, 0);
  state.status = ' M file.txt';
  assert.equal((await checkDetachedSource(dir, { capture: captureFor(state) })).exitCode, 1);
  assert.deepEqual(JSON.parse(await readFile(decisionPath)).sourceGuard, { changed: true, files: ['file.txt'] });
  state.status = '';
  state.head = 'b'.repeat(40);
  await checkDetachedSource(dir, { capture: captureFor(state) });
  assert.deepEqual(JSON.parse(await readFile(decisionPath)).sourceGuard,
    { changed: true, files: ['HEAD aaaaaaa->bbbbbbb'] });
  await writeFile(join(cwd, 'new.txt'), 'new');
  state.status = '?? new.txt';
  await checkDetachedSource(dir, { capture: captureFor(state) });
  assert.deepEqual(JSON.parse(await readFile(decisionPath)).sourceGuard,
    { changed: true, files: ['new.txt', 'HEAD aaaaaaa->bbbbbbb'] });
  assert.equal((await checkDetachedSource(dir, { capture: async () => { throw Error('git unavailable'); } })).exitCode, 3);
  await writeFile(join(dir, 'source-before.json'), JSON.stringify({ unavailable: true }));
  assert.equal((await checkDetachedSource(dir, { capture: captureFor(state) })).exitCode, 3);
  await rm(join(dir, 'source-before.json'));
  assert.equal((await checkDetachedSource(dir, { capture: captureFor(state) })).exitCode, 3);
});

test('default risk is small only with escalation; explicit and disabled behavior stays intact', async () => {
  const calls = [];
  const base = { config: { escalate: false }, task: {}, options: {}, routing: {},
    runTaskFn: async (_c, task) => { calls.push(task.risk); return { exitCode: 0 }; },
    selectFn: (_c, task) => ({ worker: { id: 'writer' }, risk: task.risk }), refreshFn: async () => {}, log: () => {} };
  await runWithEscalation({ ...base, escalation: true });
  await runWithEscalation({ ...base, task: { risk: 'normal' }, escalation: true });
  await runWithEscalation({ ...base, escalation: false });
  await runWithEscalation({ ...base, task: { targets: ['a', 'b', 'c', 'd'] }, escalation: true });
  assert.deepEqual(calls, ['small', 'normal', 'normal', 'critical']);
});
