import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const gate = fileURLToPath(new URL('../bin/zs-test-gate.mjs', import.meta.url));

function invoke(context, { config, packageJson, input = 'null', args = [] } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'zs-gate-test-'));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  if (config) writeFileSync(join(cwd, 'zs-kit.json'), JSON.stringify(config));
  if (packageJson) writeFileSync(join(cwd, 'package.json'), JSON.stringify(packageJson));
  const child = spawnSync(process.execPath, [gate, ...args], { cwd, input, encoding: 'utf8', timeout: 8000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const envelope = JSON.parse(child.stdout);
  assert.deepEqual(Object.keys(envelope).sort(), ['diagnostic', 'output', 'signals']);
  assert.equal(envelope.output, null);
  assert.deepEqual(Object.keys(envelope.signals), ['verdict']);
  assert.deepEqual(Object.keys(envelope.diagnostic), ['message']);
  assert.equal(typeof envelope.diagnostic.message, 'string');
  return { ...envelope, stderr: child.stderr };
}

test('test gate accepts an explicit command that exits zero', (t) => {
  const result = invoke(t, { config: { testCommand: `node -e "console.log('passed')"` } });
  assert.equal(result.signals.verdict, 'accepted');
  assert.match(result.diagnostic.message, /exit code: 0\npassed/);
});

test('test gate rejects failed commands and keeps a bounded Unicode-safe output tail', (t) => {
  const result = invoke(t, { config: {
    testCommand: `node -e "console.log(String.fromCodePoint(0x1f600).repeat(7000));console.error('fail-marker');process.exitCode=7"`,
  } });
  assert.equal(result.signals.verdict, 'rejected');
  assert.match(result.diagnostic.message, /^\[tests\].*exit code: 7/);
  assert.match(result.diagnostic.message, /fail-marker/);
  assert.ok(result.diagnostic.message.length <= 6000);
  assert.equal(result.diagnostic.message.isWellFormed(), true);
});

test('test gate rejects a command that exceeds its deadline', (t) => {
  const result = invoke(t, { config: { testCommand: `node -e "setTimeout(()=>{},15000)"`, timeoutSec: 0.2 } });
  assert.equal(result.signals.verdict, 'rejected');
  assert.match(result.diagnostic.message, /timed out after 0.2s/);
});

test('test gate uses npm test when package.json advertises a test script', (t) => {
  const result = invoke(t, { packageJson: { scripts: { test: `node -e "console.log('npm-fallback')"` } } });
  assert.equal(result.signals.verdict, 'accepted');
  assert.match(result.diagnostic.message, /^\[tests\] npm test \| exit code: 0/);
});

test('test gate accepts a folder with no configured command', (t) => {
  const result = invoke(t);
  assert.equal(result.signals.verdict, 'accepted');
  assert.equal(result.diagnostic.message, 'no test command configured');
});

test('test gate returns a rejected verifier envelope on internal input and config errors', (t) => {
  const badInput = invoke(t, { input: 'not JSON' });
  const badConfig = invoke(t, { config: { testCommand: 5 } });
  assert.equal(badInput.signals.verdict, 'rejected');
  assert.match(badInput.stderr, /JSON/);
  assert.equal(badConfig.signals.verdict, 'rejected');
  assert.match(badConfig.stderr, /testCommand/);
});

test('test gate uses argv in an unconfigured folder and bypasses repository configuration', (t) => {
  const passed = invoke(t, { args: ['--command', `node -e "console.log('argv-test-passed')"`] });
  assert.equal(passed.signals.verdict, 'accepted');
  assert.match(passed.diagnostic.message, /exit code: 0\nargv-test-passed/);

  const failed = invoke(t, {
    config: { testCommand: 5 },
    packageJson: { scripts: { test: 'exit 0' } },
    args: ['--command', 'node -e "process.exitCode=7"'],
  });
  assert.equal(failed.signals.verdict, 'rejected');
  assert.match(failed.diagnostic.message, /exit code: 7/);
});

test('test gate uses the argv timeout and rejects invalid argv with a verifier envelope', (t) => {
  const timedOut = invoke(t, { args: ['--command', 'node -e "setTimeout(()=>{},15000)"', '--timeout', '0.2'] });
  assert.equal(timedOut.signals.verdict, 'rejected');
  assert.match(timedOut.diagnostic.message, /timed out after 0.2s/);

  const invalid = invoke(t, { args: ['--unknown', 'node'] });
  assert.equal(invalid.signals.verdict, 'rejected');
  assert.match(invalid.stderr, /Unknown test gate flag/);
});
