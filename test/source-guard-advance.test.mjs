import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkDetachedSource, sourceChanges } from '../lib/run.mjs';

const exec = promisify(execFile);
const hashEmpty = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const snapshot = (head, branch = 'main', extra = {}) => ({
  head, branch, entries: [], diffHash: hashEmpty, untrackedHashes: {}, ...extra,
});

test('clean same-branch fast-forward is benign; unrelated working changes are not', async () => {
  const before = snapshot('a'.repeat(40));
  const after = snapshot('b'.repeat(40));
  assert.deepEqual(await sourceChanges(before, after, { isAncestor: async () => true }), {
    changed: false, headAdvanced: { from: before.head, to: after.head },
  });
  assert.deepEqual(await sourceChanges(before, snapshot(after.head, 'main', { entries: [' M file'] }), {
    isAncestor: async () => true,
  }), { changed: true, files: ['file', `HEAD ${before.head.slice(0, 7)}->${after.head.slice(0, 7)}`] });
  assert.deepEqual(await sourceChanges(before, snapshot(after.head, 'main', { diffHash: 'different' }), {
    isAncestor: async () => true,
  }), { changed: true, files: ['tracked diff', `HEAD ${before.head.slice(0, 7)}->${after.head.slice(0, 7)}`] });
});

test('branch changes, rewrites, failed ancestry checks, and detached moves fail closed', async () => {
  const before = snapshot('a'.repeat(40)); const after = snapshot('b'.repeat(40));
  assert.equal((await sourceChanges(before, snapshot(after.head, 'other'), { cwd: 'repo' })).changed, true);
  assert.equal((await sourceChanges(before, after, { isAncestor: async () => false })).changed, true);
  assert.equal((await sourceChanges(before, after, { isAncestor: async () => { throw Error('git failed'); } })).changed, true);
  assert.equal((await sourceChanges({ ...before, branch: undefined }, { ...after, branch: undefined }, {
    isAncestor: async () => true,
  })).changed, true);
});

async function repo(t) {
  const dir = await mkdtemp(join(tmpdir(), 'zs-source-advance-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => exec('git', args, { cwd: dir }).then(({ stdout }) => stdout.trim());
  await git('init', '-b', 'main'); await git('config', 'user.name', 'Test'); await git('config', 'user.email', 'test@example.invalid');
  await writeFile(join(dir, 'file.txt'), 'one\n'); await git('add', 'file.txt'); await git('commit', '-m', 'initial');
  return { dir, git };
}

test('detached source check accepts a real commit made in the snapshotted checkout', async (t) => {
  const { dir, git } = await repo(t); const runDir = await mkdtemp(join(tmpdir(), 'zs-source-run-'));
  t.after(() => rm(runDir, { recursive: true, force: true }));
  const oldHead = await git('rev-parse', 'HEAD');
  const before = snapshot(oldHead, 'main');
  await writeFile(join(runDir, 'source-before.json'), JSON.stringify(before));
  const decisionPath = join(runDir, 'decision.json');
  await writeFile(decisionPath, JSON.stringify({ request: { cwd: dir } }));
  await writeFile(join(dir, 'file.txt'), 'one\ntwo\n'); await git('commit', '-am', 'advance');
  const info = t.mock.method(console, 'info', () => {});
  const result = await checkDetachedSource(runDir);
  assert.equal(result.exitCode, 0);
  const newHead = await git('rev-parse', 'HEAD');
  assert.deepEqual(JSON.parse(await readFile(decisionPath, 'utf8')).sourceGuard, {
    changed: false, headAdvanced: { from: oldHead, to: newHead },
  });
  assert.ok(info.mock.calls.some(({ arguments: [line] }) => line ===
    `Bilgi: kaynak dalı koşu sırasında ilerledi (${oldHead.slice(0, 7)}->${newHead.slice(0, 7)}); kirlenme sayılmadı.`));
});

test('detached source check rejects a branch advanced while its checkout stays stale', async (t) => {
  const { dir, git } = await repo(t);
  const clone = await mkdtemp(join(tmpdir(), 'zs-source-clone-'));
  t.after(() => rm(clone, { recursive: true, force: true }));
  const runDir = await mkdtemp(join(tmpdir(), 'zs-source-run-stale-'));
  t.after(() => rm(runDir, { recursive: true, force: true }));
  const oldHead = await git('rev-parse', 'HEAD');
  await writeFile(join(runDir, 'source-before.json'), JSON.stringify(snapshot(oldHead, 'main')));
  const decisionPath = join(runDir, 'decision.json');
  await writeFile(decisionPath, JSON.stringify({ request: { cwd: dir } }));

  await exec('git', ['clone', dir, clone]);
  const cloneGit = (...args) => exec('git', args, { cwd: clone }).then(({ stdout }) => stdout.trim());
  await cloneGit('config', 'user.name', 'Test'); await cloneGit('config', 'user.email', 'test@example.invalid');
  await writeFile(join(clone, 'file.txt'), 'one\ntwo\n'); await cloneGit('commit', '-am', 'advance elsewhere');
  const newHead = await cloneGit('rev-parse', 'HEAD');
  await git('fetch', clone, 'main');
  await git('update-ref', 'refs/heads/main', newHead);

  const result = await checkDetachedSource(runDir);
  assert.equal(result.exitCode, 1);
  assert.equal(JSON.parse(await readFile(decisionPath, 'utf8')).sourceGuard.changed, true);
});

