import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { test } from 'node:test';
import { captureProgram, resolveBatchProgram } from '../lib/process.mjs';

test('resolveBatchProgram finds a bare batch file in PATH (case-insensitive key) and skips non-files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'zs-resolve-batch-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));

  const firstDir = join(root, 'first');
  const secondDir = join(root, 'second');
  await mkdir(join(firstDir, 'tool.cmd'), { recursive: true });
  await mkdir(secondDir, { recursive: true });
  const toolPath = join(secondDir, 'tool.cmd');
  await writeFile(toolPath, '@echo ok\r\n', 'utf8');

  const fakePath = [firstDir, secondDir].join(delimiter);
  assert.equal(resolveBatchProgram('tool.cmd', { PATH: fakePath }), resolve(toolPath));
  assert.equal(resolveBatchProgram('tool.cmd', { Path: fakePath }), resolve(toolPath));
});

test('resolveBatchProgram returns the bare name when not found in PATH', async (t) => {
  const emptyDir = await mkdtemp(join(tmpdir(), 'zs-resolve-miss-'));
  t.after(() => rm(emptyDir, { recursive: true, force: true, maxRetries: 3 }));

  assert.equal(resolveBatchProgram('missing.cmd', { PATH: emptyDir }), 'missing.cmd');
  assert.equal(resolveBatchProgram('missing.cmd', {}), 'missing.cmd');
});

test('resolveBatchProgram leaves a program with a directory part unchanged', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'zs-resolve-dir-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  await writeFile(join(root, 'tool.cmd'), '@echo ok\r\n', 'utf8');

  assert.equal(resolveBatchProgram('sub/tool.cmd', { PATH: root }), 'sub/tool.cmd');
  assert.equal(resolveBatchProgram('sub\\tool.cmd', { PATH: root }), 'sub\\tool.cmd');
  const abs = join(root, 'tool.cmd');
  assert.equal(resolveBatchProgram(abs, { PATH: root }), abs);
});

test('captureProgram expands %~dp0 to batch file directory when invoked by bare name on win32', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'zs-batch-dp0-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));

  const binDir = join(root, 'bin');
  const workDir = join(root, 'work');
  await mkdir(binDir, { recursive: true });
  await mkdir(workDir, { recursive: true });
  await writeFile(join(binDir, 'show-dp0.cmd'), '@echo %~dp0\r\n', 'utf8');

  const env = { ...process.env };
  const existingPathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path');
  const existingPath = existingPathKey ? env[existingPathKey] : '';
  if (existingPathKey) delete env[existingPathKey];
  env.Path = existingPath ? `${binDir}${delimiter}${existingPath}` : binDir;

  const output = await captureProgram('show-dp0.cmd', [], { cwd: workDir, env });
  const reportedDir = resolve(output.trim());
  assert.equal(reportedDir.toLowerCase(), resolve(binDir).toLowerCase());
  assert.notEqual(reportedDir.toLowerCase(), resolve(workDir).toLowerCase());
});
