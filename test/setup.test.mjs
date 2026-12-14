import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { linkDirectories, parseSetupArgs, resolveSetupPlan, setupArgs, validateLinkDir } from '../lib/setup.mjs';

const setup = fileURLToPath(new URL('../bin/zs-setup.mjs', import.meta.url));

function temp(context) {
  const dir = mkdtempSync(join(tmpdir(), 'zs-setup-test-'));
  context.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return dir;
}

function checkouts(context) {
  const root = temp(context);
  const source = join(root, 'source');
  const worktree = join(root, 'worktree');
  mkdirSync(join(source, 'web', 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(source, 'web', 'node_modules', 'dep', 'index.js'), 'ok');
  mkdirSync(worktree);
  return { root, source, worktree };
}

function invoke(args, cwd, env = process.env) {
  const child = spawnSync(process.execPath, [setup, ...args], { cwd, input: 'null', encoding: 'utf8', timeout: 15000, env });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  return { ...JSON.parse(child.stdout), stderr: child.stderr };
}

test('validateLinkDir normalizes relative paths and rejects absolute or escaping ones', () => {
  assert.equal(validateLinkDir('web\\node_modules'), 'web/node_modules');
  assert.equal(validateLinkDir('./a/./b/'), 'a/b');
  for (const bad of ['', '..', '../x', 'a/../../x', 'C:\\x', 'C:x', '\\\\server\\share', '/abs', 5, 'a\0b']) {
    assert.throws(() => validateLinkDir(bad), /linkDirs entry must/);
  }
});

test('parseSetupArgs validates flags, repeated --link and the absolute source root', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const parsed = parseSetupArgs(['--command', 'npm ci', '--timeout', '9', '--link', 'a/b', '--link', 'c', '--source-root', root, '--env', 'X,Y']);
  assert.deepEqual(parsed, { command: 'npm ci', timeoutSec: 9, linkDirs: ['a/b', 'c'], sourceRoot: root, env: ['X', 'Y'] });
  assert.equal(parseSetupArgs([]).command, undefined);
  assert.throws(() => parseSetupArgs(['--link', 'a']), /absolute --source-root/);
  assert.throws(() => parseSetupArgs(['--link', 'a', '--source-root', 'relative']), /absolute --source-root/);
  assert.throws(() => parseSetupArgs(['--timeout', '1']), /requires --command/);
  assert.throws(() => parseSetupArgs(['--command', 'x', '--command', 'y']), /Duplicate/);
  assert.throws(() => parseSetupArgs(['--bogus', 'x']), /Unknown setup flag/);
  assert.throws(() => parseSetupArgs(['--command']), /requires a string value/);
});

test('resolveSetupPlan reads setupCommand, linkDirs and testEnv from zs-kit.json and builds pinned argv', async (t) => {
  const dir = temp(t);
  assert.deepEqual(setupArgs(await resolveSetupPlan(dir), { sourceRoot: dir }), []);
  writeFileSync(join(dir, 'zs-kit.json'), JSON.stringify({
    setupCommand: 'npm ci', linkDirs: ['web\\node_modules'], testEnv: ['FOO'],
  }));
  const plan = await resolveSetupPlan(dir);
  assert.deepEqual(plan.linkDirs, ['web/node_modules']);
  assert.deepEqual(setupArgs(plan, { sourceRoot: dir }), [
    '--command', 'npm ci', '--timeout', '900', '--link', 'web/node_modules', '--source-root', dir, '--env', 'FOO',
  ]);
  writeFileSync(join(dir, 'zs-kit.json'), JSON.stringify({ linkDirs: ['../escape'] }));
  await assert.rejects(resolveSetupPlan(dir), /inside the checkout/);
  writeFileSync(join(dir, 'zs-kit.json'), JSON.stringify({ linkDirs: 'web' }));
  await assert.rejects(resolveSetupPlan(dir), /linkDirs must be a list/);
});

test('linkDirectories creates a junction to the source checkout directory and is idempotent', async (t) => {
  const { source, worktree } = checkouts(t);
  assert.deepEqual(await linkDirectories({ sourceRoot: source, targetRoot: worktree, linkDirs: ['web/node_modules'] }), ['web/node_modules']);
  const target = join(worktree, 'web', 'node_modules');
  assert.equal(lstatSync(target).isSymbolicLink(), true);
  assert.equal(realpathSync(target), realpathSync(join(source, 'web', 'node_modules')));
  assert.equal(readFileSync(join(target, 'dep', 'index.js'), 'utf8'), 'ok');
  assert.deepEqual(await linkDirectories({ sourceRoot: source, targetRoot: worktree, linkDirs: ['web/node_modules'] }), []);
});

test('linkDirectories refuses missing sources, files, existing targets, escapes, and does nothing in the source checkout itself', async (t) => {
  const { root, source, worktree } = checkouts(t);
  writeFileSync(join(source, 'file.txt'), 'x');
  mkdirSync(join(worktree, 'occupied'));
  mkdirSync(join(source, 'occupied'));
  const link = (linkDirs) => linkDirectories({ sourceRoot: source, targetRoot: worktree, linkDirs });
  await assert.rejects(link(['missing']), /does not exist/);
  await assert.rejects(link(['file.txt']), /not a directory/);
  await assert.rejects(link(['occupied']), /already exists/);
  await assert.rejects(link(['../outside']), /linkDirs entry must/);
  mkdirSync(join(root, 'outside'));
  let junction;
  try {
    const { symlinkSync } = await import('node:fs');
    symlinkSync(join(root, 'outside'), join(source, 'sneaky'), 'junction');
    junction = true;
  } catch {
    junction = false;
  }
  if (junction) await assert.rejects(link(['sneaky']), /escapes the source checkout/);
  assert.deepEqual(await linkDirectories({ sourceRoot: source, targetRoot: source, linkDirs: ['web/node_modules'] }), []);
});

test('zs-setup links directories and runs the setup command inside the worktree with a minimal environment', (t) => {
  const { source, worktree } = checkouts(t);
  const script = `node -e "require('fs').writeFileSync('setup-ran.txt', String(process.env.ZS_SETUP_SECRET))"`;
  const result = invoke(['--command', script, '--link', 'web/node_modules', '--source-root', source], worktree,
    { ...process.env, ZS_SETUP_SECRET: 'leak' });
  assert.equal(result.signals.verdict, 'accepted', result.diagnostic.message);
  assert.match(result.diagnostic.message, /exit code: 0.*linked: web\/node_modules/);
  assert.equal(readFileSync(join(worktree, 'setup-ran.txt'), 'utf8'), 'undefined');
  assert.equal(lstatSync(join(worktree, 'web', 'node_modules')).isSymbolicLink(), true);
});

test('zs-setup rejects a failing command, a timeout and a bad link', (t) => {
  const { source, worktree } = checkouts(t);
  const failed = invoke(['--command', 'node -e "console.error(1);process.exitCode=5"'], worktree);
  assert.equal(failed.signals.verdict, 'rejected');
  assert.match(failed.diagnostic.message, /^\[setup\].*exit code: 5/);
  const timedOut = invoke(['--command', 'node -e "setTimeout(()=>{},15000)"', '--timeout', '0.2'], worktree);
  assert.equal(timedOut.signals.verdict, 'rejected');
  assert.match(timedOut.diagnostic.message, /timed out after 0.2s/);
  const badLink = invoke(['--link', 'missing', '--source-root', source], worktree);
  assert.equal(badLink.signals.verdict, 'rejected');
  assert.match(badLink.diagnostic.message, /does not exist/);
});

test('linkDirectories rejects target parent junctions that escape the worktree', async (t) => {
  const { root, source, worktree } = checkouts(t);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  let junction;
  try {
    const { symlinkSync } = await import('node:fs');
    symlinkSync(outside, join(worktree, 'web'), 'junction');
    junction = true;
  } catch {
    junction = false;
  }
  if (!junction) return;
  await assert.rejects(
    linkDirectories({ sourceRoot: source, targetRoot: worktree, linkDirs: ['web/node_modules'] }),
    /parent escapes the worktree/,
  );
  assert.throws(() => lstatSync(join(outside, 'node_modules')), { code: 'ENOENT' });
});

test('setupArgs and parseSetupArgs enforce runtime schema argv count and length limits', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const atLimit = Array.from({ length: 62 }, (_, index) => `dir-${index}`);
  const exactArgs = setupArgs({ linkDirs: atLimit, timeoutSec: 60, testEnv: [] }, { sourceRoot: root });
  assert.equal(exactArgs.length + 2, 128);

  const tooMany = Array.from({ length: 63 }, (_, index) => `dir-${index}`);
  assert.throws(
    () => setupArgs({ linkDirs: tooMany, timeoutSec: 60, testEnv: [] }, { sourceRoot: root }),
    /runtime schema limit.*130 items \(max 128\)/,
  );
  assert.throws(
    () => parseSetupArgs(Array.from({ length: 64 }, (_, index) => ['--link', `d${index}`]).flat()),
    /runtime schema limit/,
  );

  const maxCmd = 'a'.repeat(8192);
  assert.equal(parseSetupArgs(['--command', maxCmd]).command.length, 8192);
  assert.throws(
    () => setupArgs({ setupCommand: 'a'.repeat(8193), linkDirs: [], timeoutSec: 60, testEnv: [] }, { sourceRoot: root }),
    /maxLength \(8192\)/,
  );
});

test('zs-setup masks secrets across the full output before truncating to the diagnostic limit', (t) => {
  const { worktree } = checkouts(t);
  const script = `node -e "process.stdout.write('a'.repeat(200) + ' sk-boundarysecret1234567890' + 'b'.repeat(5860)); process.exitCode = 1"`;
  const result = invoke(['--command', script], worktree);
  assert.equal(result.signals.verdict, 'rejected');
  assert.equal(result.diagnostic.message.includes('boundarysecret'), false);
  assert.equal(result.diagnostic.message.includes('1234567890'), false);
  assert.ok(result.diagnostic.message.length <= 6000);
});
