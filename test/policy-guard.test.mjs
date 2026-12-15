import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { checkPolicyPaths, parseTestGateArgs, resolveTestPlan, testGateArgs } from '../lib/test-gate.mjs';

const exec = promisify(execFile);
const gate = fileURLToPath(new URL('../bin/zs-test-gate.mjs', import.meta.url));

async function repo(t, config) {
  const cwd = await mkdtemp(join(tmpdir(), 'zs-policy-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await exec('git', ['init', '-q'], { cwd });
  await exec('git', ['config', 'user.email', 'policy-test@example.invalid'], { cwd });
  await exec('git', ['config', 'user.name', 'Policy Test'], { cwd });
  await mkdir(join(cwd, 'src'), { recursive: true });
  await writeFile(join(cwd, 'src', 'a.js'), 'original\n');
  if (config) await writeFile(join(cwd, 'zs-kit.json'), JSON.stringify(config));
  await exec('git', ['add', '.'], { cwd });
  await exec('git', ['commit', '-qm', 'initial'], { cwd });
  return cwd;
}

test('policy guard rejects default policy edits and accepts ordinary source changes', async (t) => {
  const cwd = await repo(t);
  await writeFile(join(cwd, 'AGENTS.md'), 'changed\n');
  let result = await checkPolicyPaths(cwd);
  assert.deepEqual(result, { ok: false, message: 'Politika dosyası değişikliği: AGENTS.md' });
  await rm(join(cwd, 'AGENTS.md'));
  await mkdir(join(cwd, '.claude'), { recursive: true });
  await writeFile(join(cwd, '.claude', 'settings.json'), '{}');
  result = await checkPolicyPaths(cwd);
  assert.equal(result.ok, false);
  assert.match(result.message, /\.claude\/settings\.json/);
  await rm(join(cwd, '.claude'), { recursive: true });
  await writeFile(join(cwd, 'src', 'a.js'), 'changed\n');
  assert.deepEqual(await checkPolicyPaths(cwd), { ok: true });
});

test('policy guard applies additional policyPaths from zs-kit.json', async (t) => {
  const cwd = await repo(t, { policyPaths: ['config/secrets/**'] });
  await mkdir(join(cwd, 'config', 'secrets'), { recursive: true });
  await writeFile(join(cwd, 'config', 'secrets', 'rules.json'), '{}');
  assert.match((await checkPolicyPaths(cwd)).message, /config\/secrets\/rules\.json/);
});

test('policy guard rejects invalid policyPaths configuration', async (t) => {
  const cwd = await repo(t, { policyPaths: [''] });
  const result = await checkPolicyPaths(cwd);
  assert.equal(result.ok, false);
  assert.match(result.message, /Yapılandırma hatası/);
});

test('policy guard catches rename into a protected path', async (t) => {
  const cwd = await repo(t);
  await exec('git', ['mv', 'src/a.js', 'AGENTS.md'], { cwd });
  const result = await checkPolicyPaths(cwd);
  assert.equal(result.ok, false);
  assert.match(result.message, /AGENTS\.md/);
});

test('policy edits require the explicit gate flag to be skipped', async (t) => {
  const cwd = await repo(t);
  await writeFile(join(cwd, 'AGENTS.md'), 'changed\n');
  const plan = await resolveTestPlan(cwd);
  const args = testGateArgs({ testPlan: plan, allowPolicyEdits: true });
  assert.equal(parseTestGateArgs(args).allowPolicyEdits, true);
  assert.ok(args.includes('--allow-policy-edits'));
  const result = spawnSync(process.execPath, [gate, ...testGateArgs({ testPlan: plan, allowPolicyEdits: true, allowNoTests: true })], {
    cwd, input: 'null', encoding: 'utf8', timeout: 8000,
  });
  assert.ifError(result.error);
  assert.equal(JSON.parse(result.stdout).signals.verdict, 'accepted', result.stderr);
});

test('policy guard skips paths outside a git work tree', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'zs-policy-outside-'));
  try {
    assert.deepEqual(await checkPolicyPaths(cwd), { ok: true, skipped: 'not-a-repo' });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
