import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { findLinks, unlinkWorktreeLinks } from '../lib/link-guard.mjs';
import { linkDirectories } from '../lib/setup.mjs';

const git = (cwd, args) => promisify(execFile)('git', ['-C', cwd, ...args]);

test('unlinkWorktreeLinks removes junctions/symlinks without touching live folders; worktree removal then keeps live files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'zs-link-guard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  await mkdir(join(repo, '.venv', 'lib'), { recursive: true });
  await writeFile(join(repo, '.venv', 'lib', 'live.py'), 'live');
  await writeFile(join(repo, '.gitignore'), '.venv\n');
  await git(repo, ['init', '-q', '-b', 'main']);
  await git(repo, ['config', 'user.email', 't@example.com']);
  await git(repo, ['config', 'user.name', 'T']);
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-qm', 'init']);
  const wt = join(root, 'wt');
  await git(repo, ['worktree', 'add', '-q', '--detach', wt]);
  assert.deepEqual(await linkDirectories({ sourceRoot: repo, targetRoot: wt, linkDirs: ['.venv'] }), ['.venv']);
  await mkdir(join(wt, 'nested'));
  await symlink(join(repo, '.venv'), join(wt, 'nested', 'again'), 'junction');
  assert.equal((await findLinks(wt)).length, 2);

  await unlinkWorktreeLinks(wt);
  assert.deepEqual(await findLinks(wt), []);
  await git(repo, ['worktree', 'remove', '--force', wt]);
  assert.equal(await lstat(wt).catch(() => null), null);
  assert.equal(await readFile(join(repo, '.venv', 'lib', 'live.py'), 'utf8'), 'live');
});
