import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { defaultConfig, readConfig } from '../lib/config.mjs';
import { parseQuota } from '../lib/quota.mjs';
import { rankLanes, selectLanes } from '../lib/route.mjs';
import { runOptions, runTask, sourceChanges } from '../lib/run.mjs';

const config = await readConfig(defaultConfig);
const graph = await readFile(new URL('../fixtures/software-change.none.graph.json', import.meta.url), 'utf8');
const quota = parseQuota([
  'codex: 5h=3% | weekly=51% | reset=00:14 | status=OK | wreset=2026-12-19 19:47',
  'antigravity: 5h=20% | weekly=62% | reset=09:21 | status=OK | wreset=2026-12-19 18:00',
].join('\n'));
const now = new Date(2026, 11, 13, 20);
const fixturePlan = async () => ({ command: 'npm test', source: 'package.json' });
const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
const routing = { env: {}, quota, now, redact: (value) => value };

async function tempRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'zs-kit-source-guard-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function fakeSpawn(output, code = 0) {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  setImmediate(() => {
    child.stdout.end(output && JSON.stringify(output));
    child.stderr.end();
    child.emit('close', code, null);
  });
  return child;
}

// Fake git for the source repository: the status and HEAD are controlled by the test.
function fakeGit(state) {
  return async (program, args) => {
    if (program !== 'git') return graph;
    if (args.includes('rev-parse')) {
      if (state.failRevParse) throw new Error('git rev-parse failed');
      return `${state.head}\n`;
    }
    if (args.includes('--porcelain=v1')) {
      if (state.failStatus) throw new Error('git status failed');
      return state.status;
    }
    return '';
  };
}

async function runWorktree(t, state, duringRun) {
  const runsRoot = await tempRoot(t);
  const cwd = await tempRoot(t);
  const input = join(await tempRoot(t), 'input.json');
  await writeFile(input, JSON.stringify({ task: 'Görev' }));
  const result = await runTask(config, { title: 'Task', input, cwd }, runOptions({ worktree: true }), routing, selection, {
    runsRoot, resolvePlan: fixturePlan, brain: async () => ({ block: '', records: 0, chars: 0 }),
    capture: fakeGit(state),
    spawn: () => {
      duringRun?.(state);
      return fakeSpawn({ runId: 'guard-run', terminalResult: { status: 'succeeded' } }, 0);
    },
  });
  const decision = JSON.parse(await readFile(join(result.runDir, 'decision.json'), 'utf8'));
  return { result, decision };
}

test('source snapshot diff lists changed status entries and HEAD movement', () => {
  const before = { head: 'aaaaaaa1', entries: [' M src/a.mjs'] };
  assert.deepEqual(sourceChanges(before, { head: 'aaaaaaa1', entries: [' M src/a.mjs'] }), { changed: false });
  assert.deepEqual(sourceChanges(before, { head: 'bbbbbbb2', entries: [' M src/a.mjs', '?? outside.txt'] }),
    { changed: true, files: ['outside.txt', 'HEAD aaaaaaa->bbbbbbb'] });
  const many = Array.from({ length: 60 }, (_, index) => `?? f${index}.txt`);
  const capped = sourceChanges({ head: 'a', entries: [] }, { head: 'a', entries: many });
  assert.equal(capped.changed, true);
  assert.equal(capped.files.length, 50);
});

test('an unchanged source repository passes the worktree run through', async (t) => {
  t.mock.method(console, 'error', () => {});
  const state = { head: 'a'.repeat(40), status: ' M src/a.mjs\n' };
  const { result, decision } = await runWorktree(t, state);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(decision.sourceGuard, { changed: false });
  assert.equal(decision.terminalResult.status, 'succeeded');
});

test('a worker write outside the worktree fails the run and names the touched files', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const state = { head: 'a'.repeat(40), status: ' M src/a.mjs\n' };
  const { result, decision } = await runWorktree(t, state, (current) => {
    current.status = ' M src/a.mjs\n?? outside.txt\n';
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.reason, 'kaynak depo kirlendi');
  assert.deepEqual(decision.sourceGuard, { changed: true, files: ['outside.txt'] });
  assert.equal(decision.exitCode, 1);
  assert.equal(decision.terminalResult.status, 'failed');
  assert.equal(decision.terminalResult.reason, 'kaynak depo kirlendi');
  assert.ok(errors.mock.calls.some(({ arguments: [message] }) => String(message).includes('outside.txt')));
});

test('an unreadable source repository makes the guarded run uncertain', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const { result, decision } = await runWorktree(t, { head: 'a'.repeat(40), status: '', failStatus: true });
  // audit 2026-12-14: an unavailable source snapshot now makes a guarded run 'uncertain' with non-zero exit
  assert.equal(result.exitCode, 1);
  assert.deepEqual(decision.sourceGuard, { unavailable: true });
  assert.equal(decision.terminalResult.status, 'uncertain');
  assert.ok(errors.mock.calls.some(({ arguments: [message] }) => String(message).includes('belirsiz')));
});

test('a HEAD that cannot be read is treated as unavailable', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { result, decision } = await runWorktree(t, { head: '', status: '', failRevParse: true });
  // audit 2026-12-14: an unavailable source snapshot now makes a guarded run 'uncertain' with non-zero exit
  assert.equal(result.exitCode, 1);
  assert.deepEqual(decision.sourceGuard, { unavailable: true });
});

test('sourceChanges detects content changes in already-modified tracked diff and untracked files', () => {
  const before = {
    head: 'aaaaaaa1',
    entries: [' M src/a.mjs', '?? new.txt'],
    diffHash: 'hash1',
    untrackedHashes: { 'new.txt': 'uhash1' },
  };
  assert.deepEqual(
    sourceChanges(before, { ...before, diffHash: 'hash2' }),
    { changed: true, files: ['tracked diff'] },
  );
  assert.deepEqual(
    sourceChanges(before, { ...before, untrackedHashes: { 'new.txt': 'uhash2' } }),
    { changed: true, files: ['new.txt'] },
  );
});
