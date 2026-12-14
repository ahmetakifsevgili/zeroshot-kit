import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveTestPlan, testGateArgs } from '../lib/test-gate.mjs';

const gate = fileURLToPath(new URL('../bin/zs-test-gate.mjs', import.meta.url));

function workdir(context, { config, packageJson } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'zs-gate-test-'));
  context.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  if (config) writeFileSync(join(cwd, 'zs-kit.json'), JSON.stringify(config));
  if (packageJson) writeFileSync(join(cwd, 'package.json'), JSON.stringify(packageJson));
  return cwd;
}

function run(cwd, { input = 'null', args = [], env = process.env } = {}) {
  const child = spawnSync(process.execPath, [gate, ...args], { cwd, input, encoding: 'utf8', timeout: 8000, env });
  assert.ifError(child.error);
  return child;
}

function envelopeOf(child) {
  assert.equal(child.status, 0, child.stderr);
  const envelope = JSON.parse(child.stdout);
  assert.deepEqual(Object.keys(envelope).sort(), ['diagnostic', 'output', 'signals']);
  assert.equal(envelope.output, null);
  assert.deepEqual(Object.keys(envelope.signals), ['verdict']);
  assert.deepEqual(Object.keys(envelope.diagnostic), ['message']);
  assert.equal(typeof envelope.diagnostic.message, 'string');
  return { ...envelope, stderr: child.stderr };
}

// Resolves the plan before the "author" runs, as zs-run does, then invokes the gate with pinned argv.
async function invoke(context, { config, packageJson, input, args, allowNoTests, env } = {}) {
  const cwd = workdir(context, { config, packageJson });
  const pinned = args ?? testGateArgs({ testPlan: await resolveTestPlan(cwd), allowNoTests });
  return envelopeOf(run(cwd, { input, args: pinned, env }));
}

test('test gate accepts a pinned command that exits zero', async (t) => {
  const result = await invoke(t, { config: { testCommand: `node -e "console.log('passed')"` } });
  assert.equal(result.signals.verdict, 'accepted');
  assert.match(result.diagnostic.message, /exit code: 0\npassed/);
});

test('test gate rejects failed commands and keeps a bounded Unicode-safe output tail', async (t) => {
  const result = await invoke(t, { config: {
    testCommand: `node -e "console.log(String.fromCodePoint(0x1f600).repeat(7000));console.error('fail-marker');process.exitCode=7"`,
  } });
  assert.equal(result.signals.verdict, 'rejected');
  assert.match(result.diagnostic.message, /^\[tests\].*exit code: 7/);
  assert.match(result.diagnostic.message, /fail-marker/);
  assert.ok(result.diagnostic.message.length <= 6000);
  assert.equal(result.diagnostic.message.isWellFormed(), true);
});

test('test gate rejects a command that exceeds its deadline', async (t) => {
  const result = await invoke(t, { config: { testCommand: `node -e "setTimeout(()=>{},15000)"`, timeoutSec: 0.2 } });
  assert.equal(result.signals.verdict, 'rejected');
  assert.match(result.diagnostic.message, /timed out after 0.2s/);
});

test('test gate pins npm test when package.json advertises a test script', async (t) => {
  const result = await invoke(t, { packageJson: { scripts: { test: `node -e "console.log('npm-fallback')"` } } });
  assert.equal(result.signals.verdict, 'accepted');
  assert.match(result.diagnostic.message, /^\[tests\] npm test \| exit code: 0/);
});

test('test gate rejects with an error exit when no test command exists unless --allow-no-tests is pinned', async (t) => {
  const cwd = workdir(t);
  const plan = await resolveTestPlan(cwd);
  assert.equal(plan.source, 'none');
  const refused = run(cwd, { args: testGateArgs({ testPlan: plan }) });
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /no test command configured/);
  const unpinned = envelopeOf(run(cwd));
  assert.equal(unpinned.signals.verdict, 'rejected');
  assert.match(unpinned.stderr, /not pinned/);
  const allowed = envelopeOf(run(cwd, { args: testGateArgs({ testPlan: plan, allowNoTests: true }) }));
  assert.equal(allowed.signals.verdict, 'accepted');
  assert.match(allowed.diagnostic.message, /no test command configured/);
});

test('test gate returns a rejected verifier envelope on internal input errors', async (t) => {
  const badInput = await invoke(t, { input: 'not JSON', config: { testCommand: 'node -v' } });
  assert.equal(badInput.signals.verdict, 'rejected');
  assert.match(badInput.stderr, /JSON/);
});

test('test plan reports invalid configuration before the author runs', async (t) => {
  const cwd = workdir(t, { config: { testCommand: 5 } });
  await assert.rejects(resolveTestPlan(cwd), /testCommand/);
});

test('test gate uses argv in an unconfigured folder and bypasses repository configuration', async (t) => {
  const passed = await invoke(t, { args: ['--command', `node -e "console.log('argv-test-passed')"`] });
  assert.equal(passed.signals.verdict, 'accepted');
  assert.match(passed.diagnostic.message, /exit code: 0\nargv-test-passed/);

  const failed = await invoke(t, {
    config: { testCommand: 5 },
    packageJson: { scripts: { test: 'exit 0' } },
    args: ['--command', 'node -e "process.exitCode=7"'],
  });
  assert.equal(failed.signals.verdict, 'rejected');
  assert.match(failed.diagnostic.message, /exit code: 7/);
});

test('test gate uses the argv timeout and rejects invalid argv with a verifier envelope', async (t) => {
  const timedOut = await invoke(t, { args: ['--command', 'node -e "setTimeout(()=>{},15000)"', '--timeout', '0.2'] });
  assert.equal(timedOut.signals.verdict, 'rejected');
  assert.match(timedOut.diagnostic.message, /timed out after 0.2s/);

  const invalid = await invoke(t, { args: ['--unknown', 'node'] });
  assert.equal(invalid.signals.verdict, 'rejected');
  assert.match(invalid.stderr, /Unknown test gate flag/);
});

test('test gate ignores repository config rewritten after pinning and rejects changed test entry points', async (t) => {
  const cwd = workdir(t, { config: { testCommand: 'node -e "process.exitCode=3"' }, packageJson: { scripts: { test: 'node -e "process.exitCode=3"' } } });
  const args = testGateArgs({ testPlan: await resolveTestPlan(cwd) });
  writeFileSync(join(cwd, 'zs-kit.json'), JSON.stringify({ testCommand: 'node -e "process.exitCode=0"' }));
  const zsChanged = envelopeOf(run(cwd, { args }));
  assert.equal(zsChanged.signals.verdict, 'rejected');
  assert.match(zsChanged.diagnostic.message, /^\[tests\] test giriş noktası değişti/);

  writeFileSync(join(cwd, 'zs-kit.json'), JSON.stringify({ testCommand: 'node -e "process.exitCode=3"' }));
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts: { test: 'exit 0' } }));
  const scriptChanged = envelopeOf(run(cwd, { args }));
  assert.match(scriptChanged.diagnostic.message, /^\[tests\] test giriş noktası değişti/);

  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exitCode=3"' } }));
  const restored = envelopeOf(run(cwd, { args }));
  assert.match(restored.diagnostic.message, /exit code: 3/);
});

test('test gate gives the test process only the explicit allowlist plus declared testEnv names', async (t) => {
  const probe = `node -e "console.log(JSON.stringify([process.env.ZS_SECRET_PROBE ?? null, process.env.ZS_DECLARED_PROBE ?? null, process.env.NODE_OPTIONS ?? null, process.env.NODE_ZS_PROBE ?? null, process.env.NPM_CONFIG__AUTHTOKEN ?? null, process.env.NODE_ENV ?? null, process.env.npm_config_cache ?? null]))"`;
  const result = await invoke(t, {
    config: { testCommand: probe, testEnv: ['ZS_DECLARED_PROBE'] },
    env: {
      ...process.env,
      ZS_SECRET_PROBE: 'secret-value',
      ZS_DECLARED_PROBE: 'declared',
      NODE_OPTIONS: '--no-warnings',
      NODE_ZS_PROBE: 'node-prefix',
      NPM_CONFIG__AUTHTOKEN: 'npm-secret',
      NODE_ENV: 'test',
      npm_config_cache: '/tmp/npm-cache',
    },
  });
  assert.equal(result.signals.verdict, 'accepted');
  assert.match(result.diagnostic.message, /\[null,"declared",null,null,null,"test","\/tmp\/npm-cache"\]/);
});

test('test gate masks tokens and credential values in the diagnostic', async (t) => {
  const printer = `node -e "console.log('a sk-abcdef123456 b ghp_ABCDEF123456 c github_pat_ab12_cd34 d AKIAABCDEFGH12345 e Bearer abc.def-ghi f ' + process.env.ZS_API_TOKEN + ' -----BEGIN PRIVATE KEY-----\\nsecretbody\\n-----END PRIVATE KEY-----'); process.exitCode = 1"`;
  const result = await invoke(t, {
    config: { testCommand: printer, testEnv: ['ZS_API_TOKEN'] },
    env: { ...process.env, ZS_API_TOKEN: 'plain-token-value-123' },
  });
  const message = result.diagnostic.message;
  assert.equal(result.signals.verdict, 'rejected');
  for (const leaked of ['sk-abcdef', 'ghp_ABC', 'github_pat_ab', 'AKIAABCD', 'abc.def-ghi', 'plain-token-value-123', 'secretbody']) {
    assert.equal(message.includes(leaked), false, leaked);
  }
  assert.match(message, /\[REDACTED\]/);
});

test('test gate masks secrets across the full output before truncating to the diagnostic limit', async (t) => {
  const printer = `node -e "process.stdout.write('x'.repeat(200) + 'sk-boundarysecret987654321 ' + process.env.ZS_API_TOKEN + 'y'.repeat(5860)); process.exitCode = 1"`;
  const result = await invoke(t, {
    config: { testCommand: printer, testEnv: ['ZS_API_TOKEN'] },
    env: { ...process.env, ZS_API_TOKEN: 'boundary-env-secret-value' },
  });
  assert.equal(result.signals.verdict, 'rejected');
  assert.ok(result.diagnostic.message.length <= 6000);
  for (const leaked of ['boundarysecret', '987654321', 'boundary-env-secret', 'secret-value']) {
    assert.equal(result.diagnostic.message.includes(leaked), false, leaked);
  }
});

test('test gate rejects edited or deleted pre-existing test files unless allowTestEdits is set, and allows new test files', async (t) => {
  const cwd = workdir(t, { config: { testCommand: `node -e "console.log('ok')"` } });
  const git = (...args) => {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 8000 });
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stderr);
  };
  mkdirSync(join(cwd, 'test'), { recursive: true });
  mkdirSync(join(cwd, '__tests__'), { recursive: true });
  mkdirSync(join(cwd, 'src'), { recursive: true });
  writeFileSync(join(cwd, 'test', 'a.test.mjs'), 'export const a = 1;\n');
  writeFileSync(join(cwd, '__tests__', 'b.js'), 'export const b = 2;\n');
  writeFileSync(join(cwd, 'src', 'app.js'), 'export const app = 3;\n');
  git('init');
  git('add', '.');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init');

  const plan = await resolveTestPlan(cwd);
  assert.deepEqual(Object.keys(plan.testFiles).sort(), ['__tests__/b.js', 'test/a.test.mjs']);
  const args = testGateArgs({ testPlan: plan });

  // Adding a new test file and editing production code is allowed.
  writeFileSync(join(cwd, 'test', 'new.test.mjs'), 'export const added = true;\n');
  writeFileSync(join(cwd, 'src', 'app.js'), 'export const app = 4;\n');
  assert.equal(envelopeOf(run(cwd, { args })).signals.verdict, 'accepted');

  // Modifying an existing test file is rejected.
  writeFileSync(join(cwd, 'test', 'a.test.mjs'), 'export const a = 999;\n');
  const edited = envelopeOf(run(cwd, { args }));
  assert.equal(edited.signals.verdict, 'rejected');
  assert.equal(edited.diagnostic.message, '[tests] mevcut test satırları değişti veya silindi: test/a.test.mjs. Mevcut testleri değiştirme/silme; yeni testleri dosyanın sonuna ya da yeni bir test dosyasına ekle.');

  // Deleting an existing test file is also rejected.
  unlinkSync(join(cwd, '__tests__', 'b.js'));
  const both = envelopeOf(run(cwd, { args }));
  assert.equal(both.signals.verdict, 'rejected');
  assert.equal(both.diagnostic.message, '[tests] mevcut test satırları değişti veya silindi: __tests__/b.js, test/a.test.mjs. Mevcut testleri değiştirme/silme; yeni testleri dosyanın sonuna ya da yeni bir test dosyasına ekle.');

  // allowTestEdits bypasses the pre-existing test file check.
  const allowedArgs = testGateArgs({ testPlan: plan, allowTestEdits: true });
  assert.equal(envelopeOf(run(cwd, { args: allowedArgs })).signals.verdict, 'accepted');

  // Custom testGlobs in zs-kit.json overrides default patterns.
  mkdirSync(join(cwd, 'checks'), { recursive: true });
  writeFileSync(join(cwd, 'checks', 'one.js'), 'export const one = 1;\n');
  writeFileSync(join(cwd, 'zs-kit.json'), JSON.stringify({
    testCommand: `node -e "console.log('ok')"`, testGlobs: ['checks/**'],
  }));
  git('add', 'checks/one.js', 'zs-kit.json');
  const customPlan = await resolveTestPlan(cwd);
  assert.deepEqual(Object.keys(customPlan.testFiles), ['checks/one.js']);
  writeFileSync(join(cwd, 'checks', 'one.js'), 'export const one = 2;\n');
  const customEdited = envelopeOf(run(cwd, { args: testGateArgs({ testPlan: customPlan }) }));
  assert.equal(customEdited.signals.verdict, 'rejected');
  assert.equal(customEdited.diagnostic.message, '[tests] mevcut test satırları değişti veya silindi: checks/one.js. Mevcut testleri değiştirme/silme; yeni testleri dosyanın sonuna ya da yeni bir test dosyasına ekle.');
});

test('test gate accepts appended original test lines and CRLF changes, and rejects edits or deletion', async (t) => {
  const cwd = workdir(t, { config: { testCommand: `node -e "console.log('ok')"` } });
  const git = (...args) => {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 8000 });
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stderr);
  };
  mkdirSync(join(cwd, 'test'), { recursive: true });
  const testFile = join(cwd, 'test', 'existing.test.mjs');
  writeFileSync(testFile, 'first line\nsecond line\n');
  git('init');
  git('add', '.');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init');
  const plan = await resolveTestPlan(cwd);
  const baseline = join(cwd, 'test-baseline.json');
  writeFileSync(baseline, JSON.stringify({ 'test/existing.test.mjs': 'first line\nsecond line\n' }));
  const args = testGateArgs({ testPlan: plan, testBaseline: baseline });

  writeFileSync(testFile, 'first line\nsecond line\nnew line\n');
  assert.equal(envelopeOf(run(cwd, { args })).signals.verdict, 'accepted');

  writeFileSync(testFile, 'first line\nchanged line\n');
  const edited = envelopeOf(run(cwd, { args }));
  assert.equal(edited.signals.verdict, 'rejected');
  assert.match(edited.diagnostic.message, /mevcut test satırları değişti veya silindi: test\/existing\.test\.mjs/);

  writeFileSync(testFile, 'first line\r\nsecond line\r\n');
  assert.equal(envelopeOf(run(cwd, { args })).signals.verdict, 'accepted');

  unlinkSync(testFile);
  const deleted = envelopeOf(run(cwd, { args }));
  assert.equal(deleted.signals.verdict, 'rejected');
  assert.match(deleted.diagnostic.message, /mevcut test satırları değişti veya silindi/);
});
