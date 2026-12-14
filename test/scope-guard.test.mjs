import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { checkAllowedPaths, parseTestGateArgs, testGateArgs } from '../lib/test-gate.mjs';

const exec = promisify(execFile);

async function repo(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'zs-scope-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await exec('git', ['init', '-q'], { cwd });
  await exec('git', ['config', 'user.email', 'scope-test@example.invalid'], { cwd });
  await exec('git', ['config', 'user.name', 'Scope Test'], { cwd });
  await mkdir(join(cwd, 'src'), { recursive: true });
  await writeFile(join(cwd, 'src', 'app.js'), 'original\n');
  await exec('git', ['add', '.'], { cwd });
  await exec('git', ['commit', '-qm', 'initial'], { cwd });
  return cwd;
}

test('scope guard skips git when allowedPaths is absent', async () => {
  assert.deepEqual(await checkAllowedPaths('missing-repo', undefined), { ok: true });
});

test('scope guard fails closed when git status cannot be read', async () => {
  const result = await checkAllowedPaths('missing-repo', ['src/**']);
  assert.equal(result.ok, false);
  assert.match(result.message, /Kapsam bekçisi git durumunu okuyamadı/);
});

test('scope guard accepts changes matching allowedPaths', async (t) => {
  const cwd = await repo(t);
  await writeFile(join(cwd, 'src', 'app.js'), 'changed\n');
  assert.deepEqual(await checkAllowedPaths(cwd, ['src/**']), { ok: true });
});

test('scope guard rejects an out-of-scope tracked edit and lists it', async (t) => {
  const cwd = await repo(t);
  await writeFile(join(cwd, 'src', 'app.js'), 'changed\n');
  const result = await checkAllowedPaths(cwd, ['docs/**']);
  assert.equal(result.ok, false);
  assert.match(result.message, /Kapsam dışı dosya değişikliği: src\/app\.js/);
  assert.match(result.message, /yalnız şu yollara izin veriyor: docs\/\*\*/);
});

test('scope guard rejects an out-of-scope untracked file', async (t) => {
  const cwd = await repo(t);
  await writeFile(join(cwd, 'extra.txt'), 'new\n');
  const result = await checkAllowedPaths(cwd, ['src/**']);
  assert.equal(result.ok, false);
  assert.match(result.message, /extra\.txt/);
});

test('scope guard permits new files matching configured testGlobs', async (t) => {
  const cwd = await repo(t);
  await mkdir(join(cwd, 'spec'), { recursive: true });
  await writeFile(join(cwd, 'spec', 'added.test.js'), 'test\n');
  assert.deepEqual(await checkAllowedPaths(cwd, ['src/**'], ['spec/**/*.test.js']), { ok: true });
});

test('scope guard rejects a rename whose destination is outside the scope', async (t) => {
  const cwd = await repo(t);
  await mkdir(join(cwd, 'docs'), { recursive: true });
  await exec('git', ['mv', 'src/app.js', 'docs/app.js'], { cwd });
  const result = await checkAllowedPaths(cwd, ['src/**']);
  assert.equal(result.ok, false);
  assert.match(result.message, /docs\/app\.js/);
});

test('allowed path patterns reject absolute paths, parent segments, and empty strings', () => {
  for (const allowedPaths of [['/absolute/**'], ['C:\\absolute\\**'], ['src/../secret'], ['']]) {
    assert.throws(() => testGateArgs({ allowedPaths }), /allowedPaths|--allowed-paths/);
  }
});

test('testGateArgs and parseTestGateArgs round-trip allowed paths', () => {
  const args = testGateArgs({ testCommand: 'node --test', allowedPaths: ['src/**', 'README.md'] });
  assert.deepEqual(args.slice(-2), ['--allowed-paths', '["src/**","README.md"]']);
  assert.deepEqual(parseTestGateArgs(args).allowedPaths, ['src/**', 'README.md']);
  assert.throws(() => parseTestGateArgs([...args, '--allowed-paths', '["lib/**"]']), /Duplicate/);
  assert.throws(() => parseTestGateArgs(['--allowed-paths', 'not-json']), /JSON array/);
});
