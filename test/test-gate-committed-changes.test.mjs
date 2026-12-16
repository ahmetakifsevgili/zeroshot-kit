import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { defaultConfig, readConfig } from '../lib/config.mjs';
import { parseQuota } from '../lib/quota.mjs';
import { rankLanes, selectLanes } from '../lib/route.mjs';
import { runOptions, runTask } from '../lib/run.mjs';
import {
  checkAllowedPaths, checkPolicyPaths, parseTestGateArgs, resolveTestPlan, testGateArgs,
} from '../lib/test-gate.mjs';

const exec = promisify(execFile);
const gate = fileURLToPath(new URL('../bin/zs-test-gate.mjs', import.meta.url));

async function initRepo(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'zs-committed-guard-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 3 }));
  await exec('git', ['init', '-q'], { cwd });
  await exec('git', ['config', 'user.email', 'committed-test@example.invalid'], { cwd });
  await exec('git', ['config', 'user.name', 'Committed Test'], { cwd });
  await mkdir(join(cwd, 'src'), { recursive: true });
  await writeFile(join(cwd, 'src', 'app.js'), 'export const v = 1;\n', 'utf8');
  await writeFile(join(cwd, 'CLAUDE.md'), '# Policy\n', 'utf8');
  await exec('git', ['add', '.'], { cwd });
  await exec('git', ['commit', '-qm', 'initial'], { cwd });
  const { stdout } = await exec('git', ['rev-parse', 'HEAD'], { cwd });
  return { cwd, base: stdout.trim() };
}

test('checkPolicyPaths detects committed CLAUDE.md change when base commit is given, and ignores it without base', async (t) => {
  const { cwd, base } = await initRepo(t);
  await writeFile(join(cwd, 'CLAUDE.md'), '# Policy modified\n', 'utf8');
  await exec('git', ['add', 'CLAUDE.md'], { cwd });
  await exec('git', ['commit', '-qm', 'edit policy'], { cwd });

  assert.deepEqual(await checkPolicyPaths(cwd), { ok: true });
  const withBase = await checkPolicyPaths(cwd, undefined, base);
  assert.equal(withBase.ok, false);
  assert.match(withBase.message, /CLAUDE\.md/);
});

test('checkAllowedPaths detects committed out-of-scope file when base commit is given', async (t) => {
  const { cwd, base } = await initRepo(t);
  await mkdir(join(cwd, 'docs'), { recursive: true });
  await writeFile(join(cwd, 'docs', 'outside.md'), 'extra\n', 'utf8');
  await exec('git', ['add', 'docs/outside.md'], { cwd });
  await exec('git', ['commit', '-qm', 'add outside doc'], { cwd });

  assert.deepEqual(await checkAllowedPaths(cwd, ['src/**']), { ok: true });
  const withBase = await checkAllowedPaths(cwd, ['src/**'], undefined, base);
  assert.equal(withBase.ok, false);
  assert.match(withBase.message, /docs\/outside\.md/);
});

test('checkPolicyPaths and checkAllowedPaths fail closed when git diff fails for unknown base commit', async (t) => {
  const { cwd } = await initRepo(t);
  const missingSha = '0'.repeat(40);

  const policy = await checkPolicyPaths(cwd, undefined, missingSha);
  assert.equal(policy.ok, false);
  assert.match(policy.message, /git durumunu okuyamadı/);

  const scope = await checkAllowedPaths(cwd, ['src/**'], undefined, missingSha);
  assert.equal(scope.ok, false);
  assert.match(scope.message, /git durumunu okuyamadı/);
});

test('parseTestGateArgs and testGateArgs validate and round-trip --base-commit', () => {
  const sha = 'a'.repeat(40);
  const args = testGateArgs({ testCommand: 'node --test', baseCommit: sha });
  assert.deepEqual(args.slice(-2), ['--base-commit', sha]);
  assert.equal(parseTestGateArgs(args).baseCommit, sha);

  assert.throws(() => parseTestGateArgs(['--base-commit', 'abc']), /--base-commit/);
  assert.throws(() => parseTestGateArgs(['--base-commit', 'g'.repeat(40)]), /--base-commit/);
  assert.throws(() => parseTestGateArgs([...args, '--base-commit', sha]), /Duplicate/);
  assert.throws(() => testGateArgs({ testCommand: 'node --test', baseCommit: 'abc' }), /baseCommit/);
});

test('zs-test-gate CLI rejects committed policy edit when --base-commit is passed', async (t) => {
  const { cwd, base } = await initRepo(t);
  await writeFile(join(cwd, 'CLAUDE.md'), '# Tampered\n', 'utf8');
  await exec('git', ['add', 'CLAUDE.md'], { cwd });
  await exec('git', ['commit', '-qm', 'tamper policy'], { cwd });

  const plan = await resolveTestPlan(cwd);
  const args = testGateArgs({ testPlan: plan, allowNoTests: true, baseCommit: base });
  const child = spawnSync(process.execPath, [gate, ...args], {
    cwd, input: 'null', encoding: 'utf8', timeout: 8000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const envelope = JSON.parse(child.stdout);
  assert.equal(envelope.signals.verdict, 'rejected');
  assert.match(envelope.diagnostic.message, /CLAUDE\.md/);
});

test('runTask pins HEAD SHA as --base-commit in the test gate runtime command', async (t) => {
  const { cwd, base } = await initRepo(t);
  const runsRoot = await mkdtemp(join(tmpdir(), 'zs-committed-runs-'));
  t.after(() => rm(runsRoot, { recursive: true, force: true, maxRetries: 3 }));
  const config = await readConfig(defaultConfig);
  const graph = await readFile(new URL('../fixtures/software-change.none.graph.json', import.meta.url), 'utf8');
  const quota = parseQuota([
    'codex: 5h=3% | weekly=51% | reset=00:14 | status=OK | wreset=2026-12-19 19:47',
    'antigravity: 5h=20% | weekly=62% | reset=09:21 | status=OK | wreset=2026-12-19 18:00',
  ].join('\n'));
  const now = new Date(2026, 11, 13, 20);
  const routing = { env: {}, quota, now, redact: (text) => text };
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
  const { runDir } = await runTask(
    config,
    { title: 'Base commit check', input: 'fixtures/input.json', cwd, allowNoTests: true },
    runOptions({ 'dry-run': true }),
    routing,
    selection,
    { capture: async () => graph, runsRoot },
  );
  const runtime = JSON.parse(await readFile(join(runDir, 'runtime.json'), 'utf8'));
  const cmd = runtime.nodes.tests.command;
  const flagIndex = cmd.indexOf('--base-commit');
  assert.ok(flagIndex !== -1, `Expected --base-commit in ${JSON.stringify(cmd)}`);
  assert.equal(cmd[flagIndex + 1], base);
});
