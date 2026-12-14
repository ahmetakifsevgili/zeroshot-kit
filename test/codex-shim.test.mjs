import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { codexShimDir, defaultConfig, readConfig, zeroshotEnv } from '../lib/config.mjs';
import { createTurnTracker, exitDecision, resolveRealCodex, runShim } from '../lib/codex-shim.mjs';
import { availableHarnesses } from '../lib/run.mjs';
import { removeDirWithRetry } from './cleanup.mjs';

const shimPath = fileURLToPath(new URL('../lib/codex-shim.mjs', import.meta.url));
const turnCompleted = '{"type":"turn.completed","usage":{"input_tokens":1}}';
const turnFailed = '{"type":"turn.failed","error":{"message":"x"}}';

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'zs-codex-shim-test-'));
  t.after(() => removeDirWithRetry(dir));
  return dir;
}

// Writes a fake Codex entry that prints `stdout` byte-for-byte and exits with `code`.
async function fakeCodex(t, { stdout, code }) {
  const dir = await tempDir(t);
  const file = join(dir, 'fake-codex.js');
  const payload = Buffer.from(stdout, 'utf8').toString('base64');
  await writeFile(file, [
    `process.stdout.write(Buffer.from(${JSON.stringify(payload)}, 'base64'));`,
    `process.stdout.write(JSON.stringify(process.argv.slice(2)) + '\\n');`,
    `process.exitCode = ${code};`,
  ].join('\n'));
  return file;
}

function runCli(args, env) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [shimPath, ...args], {
      env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', fail);
    child.on('close', (code) => done({
      code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8'),
    }));
  });
}

// Environment for a shim run that uses the given fake Codex entry.
function envFor(fakeEntry) {
  return { ...process.env, ZS_CODEX_REAL: fakeEntry };
}

const argvLine = (args) => `${JSON.stringify(args)}\n`;

test('turn.completed followed by exit 1 is reported as exit 0 with identical stdout', async (t) => {
  const stdout = `${turnCompleted}\n`;
  const fake = await fakeCodex(t, { stdout, code: 1 });
  const result = await runCli(['exec', '--json'], envFor(fake));
  assert.equal(result.code, 0);
  assert.equal(result.stdout.toString('utf8'), `${stdout}${argvLine(['exec', '--json'])}`);
  assert.match(result.stderr, /^zs-codex-shim: codex exited 1 after turn\.completed; reporting 0\n$/);
});

test('exit 1 without turn.completed is passed through', async (t) => {
  const fake = await fakeCodex(t, { stdout: '{"type":"turn.started"}\n', code: 1 });
  const result = await runCli(['exec'], envFor(fake));
  assert.equal(result.code, 1);
  assert.equal(result.stderr, '');
});

test('turn.completed followed by turn.failed and exit 1 is passed through', async (t) => {
  const fake = await fakeCodex(t, { stdout: `${turnCompleted}\n${turnFailed}\n`, code: 1 });
  const result = await runCli(['exec'], envFor(fake));
  assert.equal(result.code, 1);
  assert.equal(result.stderr, '');
});

test('exit 0 passes through with identical stdout, including output above 1 MB', async (t) => {
  const line = `${JSON.stringify({ type: 'item.completed', text: 'x'.repeat(1000) })}\n`;
  const stdout = `${line.repeat(1400)}${turnCompleted}\n`;
  assert.ok(Buffer.byteLength(stdout) > 1024 * 1024);
  const fake = await fakeCodex(t, { stdout, code: 0 });
  const result = await runCli(['exec'], envFor(fake));
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.toString('utf8'), `${stdout}${argvLine(['exec'])}`);
});

test('non-JSON stdout lines are passed through and ignored for turn tracking', async (t) => {
  const stdout = `plain log line\n{not json\n${turnCompleted}\n`;
  const fake = await fakeCodex(t, { stdout, code: 1 });
  const result = await runCli([], envFor(fake));
  assert.equal(result.code, 0);
  assert.equal(result.stdout.toString('utf8'), `${stdout}${argvLine([])}`);
});

test('missing real Codex exits 127 with a prefixed stderr line', async (t) => {
  const empty = await tempDir(t);
  const env = { ...process.env };
  delete env.ZS_CODEX_REAL;
  for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key];
  env.PATH = empty;
  const result = await runCli([], env);
  assert.equal(result.code, 127);
  assert.match(result.stderr, /^zs-codex-shim: /);
});

test('PATH resolution skips the shim own directory', async (t) => {
  const dir = await tempDir(t);
  const shimDir = resolve(dir, 'shims', 'codex');
  const otherDir = resolve(dir, 'real');
  const cmd = (d) => join(d, 'codex.cmd');
  const entry = (d) => join(d, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  const present = new Set([cmd(shimDir), cmd(otherDir), entry(otherDir)]);
  const exists = (path) => present.has(path);
  const env = { Path: [shimDir, otherDir].join(';') };
  const found = resolveRealCodex({ env, platform: 'win32', shimDir, isFile: exists, execPath: 'NODE' });
  assert.deepEqual(found, { command: 'NODE', args: [entry(otherDir)] });

  const onlyShim = resolveRealCodex({
    env: { Path: shimDir }, platform: 'win32', shimDir, isFile: exists, execPath: 'NODE',
  });
  assert.equal(onlyShim, null);
});

test('ZS_CODEX_REAL takes precedence over PATH and .js entries run with node', () => {
  const env = { ZS_CODEX_REAL: '/opt/codex/codex.js', PATH: '/usr/bin' };
  assert.deepEqual(resolveRealCodex({ env, platform: 'linux', execPath: 'NODE' }),
    { command: 'NODE', args: ['/opt/codex/codex.js'] });
  assert.deepEqual(resolveRealCodex({ env: { ZS_CODEX_REAL: '/opt/codex/codex' }, platform: 'linux' }),
    { command: '/opt/codex/codex', args: [] });
});

test('turn tracker follows the last turn-level event', () => {
  const tracker = createTurnTracker();
  assert.equal(tracker.completed, false);
  tracker.feed(turnCompleted);
  assert.equal(tracker.completed, true);
  tracker.feed(turnFailed);
  assert.equal(tracker.completed, false);
  tracker.feed('[1,2]');
  tracker.feed('garbage');
  assert.equal(tracker.completed, false);
});

test('exit decision never rewrites signal exits or non-completed failures', () => {
  assert.deepEqual(exitDecision({ code: null, completed: true }), { exitCode: 1, log: null });
  assert.deepEqual(exitDecision({ code: 3, completed: false }), { exitCode: 3, log: null });
  assert.equal(exitDecision({ code: 2, completed: true }).exitCode, 0);
});

test('runShim is usable in-process and returns the child exit code', async (t) => {
  const fake = await fakeCodex(t, { stdout: `${turnCompleted}\n`, code: 1 });
  const chunks = [];
  const out = { write: (chunk) => { chunks.push(Buffer.from(chunk)); return true; }, once() {} };
  const err = { write: () => true };
  const code = await runShim(['x'], { env: envFor(fake), out, err });
  assert.equal(code, 0);
  assert.equal(Buffer.concat(chunks).toString('utf8'), `${turnCompleted}\n${argvLine(['x'])}`);
});

test('zeroshotEnv puts the shim directory first only when codexExitShim is true', async () => {
  const config = await readConfig(defaultConfig);
  assert.equal(config.codexExitShim, false); // off by default; night config opts in
  const on = zeroshotEnv({ ...config, codexExitShim: true }, { PATH: 'original' }).PATH.split(delimiter);
  assert.equal(on[0], codexShimDir);
  assert.deepEqual(on.slice(1), [...config.extraPath, 'original']);

  const off = zeroshotEnv({ ...config, codexExitShim: false }, { PATH: 'original' }).PATH.split(delimiter);
  assert.equal(off.includes(codexShimDir), false);
  assert.deepEqual(off, [...config.extraPath, 'original']);
});

test('the shim directory alone does not make a codex lane look installed', async (t) => {
  const empty = await tempDir(t);
  const lanes = [{ harness: 'codex', enabled: true }];
  const path = [codexShimDir, empty].join(process.platform === 'win32' ? ';' : ':');
  const found = await availableHarnesses(lanes, { PATH: path, PATHEXT: '.CMD;.EXE' });
  assert.equal(found.has('codex'), false);
});

test('codexExitShim must be boolean when read from config', async (t) => {
  const dir = await tempDir(t);
  const base = await readConfig(defaultConfig);
  const path = join(dir, 'bad.config.json');
  const raw = JSON.parse(JSON.stringify(base));
  raw.codexExitShim = 'yes';
  await writeFile(path, JSON.stringify(raw));
  await assert.rejects(readConfig(path), /codexExitShim/);
});
