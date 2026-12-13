import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanOptions, cleanWorktrees, defaultWorktreesDir, formatCleanReport } from '../lib/clean.mjs';
import { defaultConfig, readConfig, zeroshotEnv } from '../lib/config.mjs';
import { captureProgram } from '../lib/process.mjs';

const config = await readConfig(defaultConfig);
const env = zeroshotEnv(config);

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function git(cwd, args) {
  return captureProgram('git', ['-C', cwd, ...args], { env, timeout: 30_000 });
}

async function setupFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'zs-kit-clean-test-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));

  const originDir = join(root, 'origin.git');
  const repoDir = join(root, 'repo');
  const worktreesDir = join(root, 'state-worktrees');
  const runsRoot = join(root, 'runs');

  await Promise.all([
    mkdir(originDir, { recursive: true }),
    mkdir(repoDir, { recursive: true }),
    mkdir(worktreesDir, { recursive: true }),
    mkdir(runsRoot, { recursive: true }),
  ]);

  await git(originDir, ['init', '--bare']);
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'Test User']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await writeFile(join(repoDir, 'README.md'), 'init\n');
  await git(repoDir, ['add', 'README.md']);
  await git(repoDir, ['commit', '-m', 'init']);
  await git(repoDir, ['remote', 'add', 'origin', originDir]);
  await git(repoDir, ['push', '-u', 'origin', 'main']);

  async function addWorktree(runId, branch, { push = false, dirty = false } = {}) {
    const wtPath = join(worktreesDir, runId);
    await git(repoDir, ['worktree', 'add', '-b', branch, wtPath, 'main']);
    await writeFile(join(wtPath, `${runId}.txt`), `${runId}\n`);
    await git(wtPath, ['add', `${runId}.txt`]);
    await git(wtPath, ['commit', '-m', `work ${runId}`]);
    if (push) await git(wtPath, ['push', '-u', 'origin', branch]);
    if (dirty) await writeFile(join(wtPath, 'uncommitted.txt'), 'dirty\n');
    return wtPath;
  }

  async function addRunRecord(dirName, decision, runLogLines = null) {
    const dir = join(runsRoot, dirName);
    await mkdir(dir, { recursive: true });
    if (decision !== null) {
      await writeFile(join(dir, 'decision.json'), JSON.stringify(decision, null, 2));
    }
    if (runLogLines !== null) {
      const content = Array.isArray(runLogLines)
        ? runLogLines.map((line) => typeof line === 'string' ? line : JSON.stringify(line)).join('\n') + '\n'
        : runLogLines;
      await writeFile(join(dir, 'run.jsonl'), content);
    }
    return dir;
  }

  return { root, originDir, repoDir, worktreesDir, runsRoot, addWorktree, addRunRecord };
}

test('cleanOptions validates flags and defaultWorktreesDir resolves next to zeroshotStateDir', () => {
  assert.deepEqual(cleanOptions({}), { apply: false, forceDirty: false, olderThanDays: null, json: false, log: false });
  assert.deepEqual(cleanOptions({ apply: true, 'older-than': '7', 'force-dirty': true, json: true, log: true }), {
    apply: true, forceDirty: true, olderThanDays: 7, json: true, log: true,
  });
  assert.equal(cleanOptions({ 'older-than': '0' }).olderThanDays, 0);
  assert.equal(cleanOptions({ 'older-than': '2.5' }).olderThanDays, 2.5);
  for (const bad of ['', '-1', 'abc', '7d', 'NaN']) {
    assert.throws(() => cleanOptions({ 'older-than': bad }), /--older-than/);
  }
  assert.match(defaultWorktreesDir(config), /state-worktrees$/);
});

test('detached cleanup reads Zeroshot status and preserves running, failed and unreadable runs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'zs-kit-detached-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktreesDir = join(root, 'worktrees');
  const runsRoot = join(root, 'runs');
  const statuses = { success: 'succeeded', failure: 'failed', active: null, unavailable: null };
  for (const runId of Object.keys(statuses)) {
    const dir = join(runsRoot, runId);
    await mkdir(dir, { recursive: true });
    await mkdir(join(worktreesDir, runId), { recursive: true });
    await writeFile(join(dir, 'decision.json'), JSON.stringify({ runId, detached: true, delivery: 'none' }));
  }
  const queried = [];
  const capture = async (program, args) => {
    if (program === config.zeroshotCmd) {
      const [, runId] = args;
      assert.deepEqual(args, ['status', runId]);
      queried.push(runId);
      if (runId === 'unavailable') throw new Error('status unavailable');
      return JSON.stringify({ runId, status: { terminalResult: statuses[runId] && { status: statuses[runId] } } });
    }
    assert.equal(program, 'git');
    assert.equal(args[0], '--no-optional-locks');
    if (args.at(-1) === '--git-common-dir') return join(root, 'repo', '.git');
    if (args.at(-1) === '--git-dir') return join(root, 'repo', '.git', 'worktrees', 'fixture');
    if (args.at(-1) === 'HEAD') return 'fixture-branch';
    assert.equal(args.at(-1), '--porcelain');
    return '';
  };
  const { report } = await cleanWorktrees(config, { worktreesDir, runsRoot, olderThanDays: 0 }, { capture });
  assert.deepEqual(queried.sort(), Object.keys(statuses).sort());
  assert.deepEqual(report.entries.map(({ runId, status, eligible }) => [runId, status, eligible]), [
    ['active', 'running', false], ['failure', 'failed', false], ['success', 'succeeded', true],
    ['unavailable', 'running', false],
  ]);
});

test('cleanWorktrees enforces the full safety matrix across dry-run, apply, older-than and force-dirty', async (t) => {
  const { repoDir, worktreesDir, runsRoot, addWorktree, addRunRecord } = await setupFixture(t);
  const now = new Date('2026-12-13T20:00:00.000Z');
  const daysAgo = (days) => new Date(now.getTime() - days * 86_400_000).toISOString();

  const wtPushed = await addWorktree('run-pushed-ok', 'zs/pushed-ok', { push: true });
  await addRunRecord('20261213-100000', {
    runId: 'run-pushed-ok', collectedAt: daysAgo(1), delivery: 'push', branch: 'zs/pushed-ok',
    terminalResult: { status: 'succeeded' },
  });

  const wtPr = await addWorktree('run-pr-ok', 'zs/pr-ok', { push: true });
  await addRunRecord('20261213-100100', {
    runId: 'run-pr-ok', collectedAt: daysAgo(1), delivery: 'pull_request', branch: 'zs/pr-ok',
    pullRequestUrl: 'https://example.test/pull/42',
    terminalResult: { status: 'succeeded' },
  });

  const wtUnpushed = await addWorktree('run-push-unpushed', 'zs/unpushed', { push: false });
  await addRunRecord('20261201-100000', {
    runId: 'run-push-unpushed', collectedAt: daysAgo(12), delivery: 'push', branch: 'zs/unpushed',
    terminalResult: { status: 'succeeded' },
  });

  const wtDirty = await addWorktree('run-dirty', 'zs/dirty', { push: true, dirty: true });
  await addRunRecord('20261212-100000', {
    runId: 'run-dirty', collectedAt: daysAgo(1), delivery: 'push', branch: 'zs/dirty',
    terminalResult: { status: 'succeeded' },
  });

  const wtNoneRecent = await addWorktree('run-none-recent', 'zs/none-recent', { push: false });
  await addRunRecord('20261211-200000', {
    runId: 'run-none-recent', collectedAt: daysAgo(2), delivery: 'none',
    terminalResult: { status: 'succeeded' },
  });

  const wtNoneOld = await addWorktree('run-none-old', 'zs/none-old', { push: false });
  await addRunRecord('20261203-200000', {
    runId: 'run-none-old', collectedAt: daysAgo(10), delivery: 'none',
    terminalResult: { status: 'succeeded' },
  });

  const wtFailed = await addWorktree('run-failed', 'zs/failed', { push: true });
  await addRunRecord('20261201-110000', {
    runId: 'run-failed', collectedAt: daysAgo(12), delivery: 'push', branch: 'zs/failed',
    terminalResult: { status: 'failed' },
  });

  const wtRunning = await addWorktree('run-running', 'zs/running', { push: true });
  await addRunRecord('20261213-195500', {
    collectedAt: daysAgo(0), delivery: 'push',
  }, [{ runId: 'run-running', status: { activeExecutions: [{ node: 'worker' }] } }]);

  const wtDetached = await addWorktree('run-detached', 'zs/detached', { push: true });
  await addRunRecord('20261213-190000', {
    runId: 'run-detached', collectedAt: daysAgo(0), delivery: 'push', detached: true, exitCode: 0,
  });

  const wtUnmatched = await addWorktree('run-unmatched', 'zs/unmatched', { push: true });

  const allPaths = [
    wtPushed, wtPr, wtUnpushed, wtDirty, wtNoneRecent,
    wtNoneOld, wtFailed, wtRunning, wtDetached, wtUnmatched,
  ];

  // 1. Default dry-run: nothing deleted, eligible items identified, NO audit log written.
  const dry = await cleanWorktrees(config, { worktreesDir, runsRoot }, { env, clock: () => now });
  assert.equal(dry.exitCode, 0);
  assert.equal(dry.report.mode, 'dry-run');
  assert.equal(dry.logPath, null);
  assert.equal(dry.report.summary.total, 10);
  assert.equal(dry.report.summary.eligible, 2);
  assert.equal(dry.report.summary.removed, 0);
  for (const path of allPaths) assert.equal(await exists(path), true, `dry-run must keep ${path}`);

  const byId = (report, id) => report.entries.find((entry) => entry.runId === id);
  assert.equal(byId(dry.report, 'run-pushed-ok').action, 'would-remove');
  assert.equal(byId(dry.report, 'run-pr-ok').action, 'would-remove');
  assert.equal(byId(dry.report, 'run-dirty').action, 'keep');
  assert.match(byId(dry.report, 'run-dirty').reason, /commitlenmemiş/);
  assert.equal(byId(dry.report, 'run-running').status, 'running');
  assert.equal(byId(dry.report, 'run-failed').status, 'failed');
  assert.equal(byId(dry.report, 'run-unmatched').status, 'bilinmiyor');
  assert.match(formatCleanReport(dry.report, dry.logPath), /SİLİNECEK/);
  assert.doesNotMatch(formatCleanReport(dry.report, dry.logPath), /Kayıt:/);

  // 2. Apply without --older-than or --force-dirty: only pushed & PR succeeded clean worktrees removed; branches kept.
  const firstApply = await cleanWorktrees(config, { apply: true, worktreesDir, runsRoot }, { env, clock: () => now });
  assert.equal(firstApply.exitCode, 0);
  assert.equal(firstApply.report.summary.removed, 2);
  assert.equal(await exists(wtPushed), false);
  assert.equal(await exists(wtPr), false);
  for (const kept of [wtUnpushed, wtDirty, wtNoneRecent, wtNoneOld, wtFailed, wtRunning, wtDetached, wtUnmatched]) {
    assert.equal(await exists(kept), true, `apply must keep ${kept}`);
  }
  assert.match(await git(repoDir, ['branch', '--list', 'zs/pushed-ok']), /zs\/pushed-ok/);
  assert.match(await git(repoDir, ['branch', '--list', 'zs/pr-ok']), /zs\/pr-ok/);
  const applyLog = JSON.parse(await readFile(firstApply.logPath, 'utf8'));
  assert.equal(applyLog.mode, 'apply');

  // 3. Apply with --older-than 7: removes run-none-old (10 days >= 7), keeps run-none-recent (2 days) & dirty & unpushed.
  const agedApply = await cleanWorktrees(
    config,
    { apply: true, olderThanDays: 7, worktreesDir, runsRoot },
    { env, clock: () => now },
  );
  assert.equal(agedApply.exitCode, 0);
  assert.equal(agedApply.report.summary.removed, 1);
  assert.equal(await exists(wtNoneOld), false);
  assert.equal(await exists(wtNoneRecent), true);
  assert.equal(await exists(wtUnpushed), true);
  assert.equal(await exists(wtDirty), true);

  // 4. Apply with --older-than 0 --force-dirty: removes dirty pushed & recent none, STILL protects unpushed/failed/running/detached/unmatched.
  const forcedApply = await cleanWorktrees(
    config,
    { apply: true, olderThanDays: 0, forceDirty: true, worktreesDir, runsRoot },
    { env, clock: () => now },
  );
  assert.equal(forcedApply.exitCode, 0);
  assert.equal(forcedApply.report.summary.removed, 2);
  assert.equal(await exists(wtDirty), false);
  assert.equal(await exists(wtNoneRecent), false);
  for (const protectedPath of [wtUnpushed, wtFailed, wtRunning, wtDetached, wtUnmatched]) {
    assert.equal(await exists(protectedPath), true, `must never remove ${protectedPath}`);
  }
});

test('cleanWorktrees reads terminalResult from run.jsonl fallback and handles missing worktreesDir', async (t) => {
  const { root, worktreesDir, runsRoot, addWorktree, addRunRecord } = await setupFixture(t);
  const now = new Date('2026-12-13T20:00:00.000Z');

  const wtFromLog = await addWorktree('run-from-jsonl', 'zs/from-jsonl', { push: true });
  await addRunRecord('20261213-150000', {
    collectedAt: now.toISOString(), delivery: 'push',
  }, [
    { runId: 'run-from-jsonl', status: { activeExecutions: [{ node: 'worker' }] } },
    { status: { terminalResult: { status: 'succeeded', output: { headBranch: 'zs/from-jsonl' } } } },
  ]);

  const result = await cleanWorktrees(config, { apply: true, worktreesDir, runsRoot }, { env, clock: () => now });
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.summary.removed, 1);
  assert.equal(await exists(wtFromLog), false);

  const missingDir = join(root, 'does-not-exist');
  const empty = await cleanWorktrees(config, { worktreesDir: missingDir, runsRoot }, { env, clock: () => now });
  assert.equal(empty.exitCode, 0);
  assert.equal(empty.report.summary.total, 0);
  assert.equal(empty.logPath, null);
});

test('cleanWorktrees protects conflicting duplicate runId records and uses newest when consistent', async (t) => {
  const { worktreesDir, runsRoot, addWorktree, addRunRecord } = await setupFixture(t);
  const now = new Date('2026-12-13T20:00:00.000Z');
  const daysAgo = (days) => new Date(now.getTime() - days * 86_400_000).toISOString();

  // Older succeeded + newer running -> protected as conflicting, newest status reflected.
  const wtNewRunning = await addWorktree('run-dup-running', 'zs/dup-running', { push: true });
  await addRunRecord('20261212-100000', {
    runId: 'run-dup-running', collectedAt: daysAgo(2), delivery: 'push', branch: 'zs/dup-running',
    terminalResult: { status: 'succeeded' },
  });
  await addRunRecord('20261213-190000', {
    runId: 'run-dup-running', collectedAt: daysAgo(0), delivery: 'push', branch: 'zs/dup-running', detached: true,
  });

  // Older failed + newer succeeded -> still protected as conflicting.
  const wtOldFailed = await addWorktree('run-dup-failed', 'zs/dup-failed', { push: true });
  await addRunRecord('20261212-110000', {
    runId: 'run-dup-failed', collectedAt: daysAgo(2), delivery: 'push', branch: 'zs/dup-failed',
    terminalResult: { status: 'failed' },
  });
  await addRunRecord('20261213-180000', {
    runId: 'run-dup-failed', collectedAt: daysAgo(0), delivery: 'push', branch: 'zs/dup-failed',
    terminalResult: { status: 'succeeded' },
  });

  // Two succeeded with conflicting delivery modes -> protected.
  const wtDeliveryDiff = await addWorktree('run-dup-delivery', 'zs/dup-delivery', { push: true });
  await addRunRecord('20261212-120000', {
    runId: 'run-dup-delivery', collectedAt: daysAgo(10), delivery: 'none', branch: 'zs/dup-delivery',
    terminalResult: { status: 'succeeded' },
  });
  await addRunRecord('20261213-120000', {
    runId: 'run-dup-delivery', collectedAt: daysAgo(1), delivery: 'push', branch: 'zs/dup-delivery',
    terminalResult: { status: 'succeeded' },
  });

  // Two consistent succeeded records: newest collectedAt (2d) overrides older (10d).
  const wtConsistent = await addWorktree('run-dup-consistent', 'zs/dup-consistent', { push: false });
  await addRunRecord('20261203-100000', {
    runId: 'run-dup-consistent', collectedAt: daysAgo(10), delivery: 'none', branch: 'zs/dup-consistent',
    terminalResult: { status: 'succeeded' },
  });
  await addRunRecord('20261211-200000', {
    runId: 'run-dup-consistent', collectedAt: daysAgo(2), delivery: 'none', branch: 'zs/dup-consistent',
    terminalResult: { status: 'succeeded' },
  });

  const res = await cleanWorktrees(
    config,
    { apply: true, olderThanDays: 7, worktreesDir, runsRoot },
    { env, clock: () => now },
  );
  assert.equal(res.exitCode, 0);
  assert.equal(res.report.summary.removed, 0);

  const byId = (id) => res.report.entries.find((e) => e.runId === id);
  assert.equal(byId('run-dup-running').status, 'running');
  assert.equal(byId('run-dup-running').reason, 'çelişkili koşu kaydı');
  assert.equal(byId('run-dup-failed').status, 'succeeded');
  assert.equal(byId('run-dup-failed').reason, 'çelişkili koşu kaydı');
  assert.equal(byId('run-dup-delivery').reason, 'çelişkili koşu kaydı');
  assert.equal(byId('run-dup-consistent').conflicting, false);
  assert.match(byId('run-dup-consistent').reason, /yaş yetersiz/);

  for (const wt of [wtNewRunning, wtOldFailed, wtDeliveryDiff, wtConsistent]) {
    assert.equal(await exists(wt), true);
  }
});

test('cleanWorktrees verifies HEAD ancestry on remote tracking branch and protects unpushed, missing-local, invalid-remote and detached HEAD', async (t) => {
  const { root, originDir, worktreesDir, runsRoot, addWorktree, addRunRecord } = await setupFixture(t);
  const now = new Date('2026-12-13T20:00:00.000Z');

  // 1. Pushed commit A, then added unpushed local commit B -> HEAD is ahead of remote.
  const wtAhead = await addWorktree('run-ahead', 'zs/ahead', { push: true });
  await writeFile(join(wtAhead, 'extra.txt'), 'unpushed\n');
  await git(wtAhead, ['add', 'extra.txt']);
  await git(wtAhead, ['commit', '-m', 'unpushed commit']);
  await addRunRecord('20261213-100000', {
    runId: 'run-ahead', collectedAt: now.toISOString(), delivery: 'push', branch: 'zs/ahead',
    terminalResult: { status: 'succeeded' },
  });

  // 2. Remote advanced via another clone so remote SHA does not exist locally (no fetch).
  const wtRemoteMissing = await addWorktree('run-remote-missing', 'zs/remote-missing', { push: true });
  const otherClone = join(root, 'other-clone');
  await git(root, ['clone', '--branch', 'zs/remote-missing', originDir, otherClone]);
  await git(otherClone, ['config', 'user.name', 'Other User']);
  await git(otherClone, ['config', 'user.email', 'other@example.com']);
  await writeFile(join(otherClone, 'remote-only.txt'), 'remote\n');
  await git(otherClone, ['add', 'remote-only.txt']);
  await git(otherClone, ['commit', '-m', 'remote only commit']);
  await git(otherClone, ['push', 'origin', 'zs/remote-missing']);
  await addRunRecord('20261213-100100', {
    runId: 'run-remote-missing', collectedAt: now.toISOString(), delivery: 'push', branch: 'zs/remote-missing',
    terminalResult: { status: 'succeeded' },
  });

  // 3. branch.<dal>.remote = '.' -> protected.
  const wtDotRemote = await addWorktree('run-dot-remote', 'zs/dot-remote', { push: true });
  await git(wtDotRemote, ['config', 'branch.zs/dot-remote.remote', '.']);
  await addRunRecord('20261213-100200', {
    runId: 'run-dot-remote', collectedAt: now.toISOString(), delivery: 'push', branch: 'zs/dot-remote',
    terminalResult: { status: 'succeeded' },
  });

  // 4. branch.<dal>.remote = '' -> protected.
  const wtEmptyRemote = await addWorktree('run-empty-remote', 'zs/empty-remote', { push: true });
  await git(wtEmptyRemote, ['config', 'branch.zs/empty-remote.remote', '']);
  await addRunRecord('20261213-100300', {
    runId: 'run-empty-remote', collectedAt: now.toISOString(), delivery: 'push', branch: 'zs/empty-remote',
    terminalResult: { status: 'succeeded' },
  });

  // 5. Detached HEAD -> protected even if branch exists on remote.
  const wtDetachedHead = await addWorktree('run-detached-head', 'zs/detached-head', { push: true });
  await git(wtDetachedHead, ['checkout', '--detach', 'HEAD']);
  await addRunRecord('20261213-100400', {
    runId: 'run-detached-head', collectedAt: now.toISOString(), delivery: 'push', branch: 'zs/detached-head',
    terminalResult: { status: 'succeeded' },
  });

  const res = await cleanWorktrees(config, { apply: true, worktreesDir, runsRoot }, { env, clock: () => now });
  assert.equal(res.exitCode, 0);
  assert.equal(res.report.summary.removed, 0);

  const byId = (id) => res.report.entries.find((e) => e.runId === id);
  assert.equal(byId('run-ahead').reason, 'HEAD uzak dalda değil');
  assert.equal(byId('run-remote-missing').reason, 'uzak commit yerelde yok');
  assert.equal(byId('run-dot-remote').reason, 'uzak depo ayarı yok veya yerel');
  assert.equal(byId('run-empty-remote').reason, 'uzak depo ayarı yok veya yerel');
  assert.equal(byId('run-detached-head').reason, 'detached HEAD');

  for (const wt of [wtAhead, wtRemoteMissing, wtDotRemote, wtEmptyRemote, wtDetachedHead]) {
    assert.equal(await exists(wt), true);
  }
});

test('cleanWorktrees does not prune external worktrees and protects symlinked paths outside real root', async (t) => {
  const { root, repoDir, worktreesDir, runsRoot, addWorktree, addRunRecord } = await setupFixture(t);
  const now = new Date('2026-12-13T20:00:00.000Z');

  // External stale worktree registration on the same repo (must NOT be pruned).
  const externalStale = join(root, 'external-stale');
  await git(repoDir, ['worktree', 'add', '-b', 'zs/external-stale', externalStale, 'main']);
  await rm(externalStale, { recursive: true, force: true });

  // External live worktree linked into worktreesDir via junction/symlink (must be kept).
  const outsideWt = join(root, 'outside-wt');
  await git(repoDir, ['worktree', 'add', '-b', 'zs/outside', outsideWt, 'main']);
  await writeFile(join(outsideWt, 'outside.txt'), 'outside\n');
  await git(outsideWt, ['add', 'outside.txt']);
  await git(outsideWt, ['commit', '-m', 'outside']);
  await git(outsideWt, ['push', '-u', 'origin', 'zs/outside']);
  await symlink(outsideWt, join(worktreesDir, 'run-escape'), process.platform === 'win32' ? 'junction' : 'dir');
  await addRunRecord('20261213-110000', {
    runId: 'run-escape', collectedAt: now.toISOString(), delivery: 'push', branch: 'zs/outside',
    terminalResult: { status: 'succeeded' },
  });

  // Legitimate worktree inside root (must be removed cleanly).
  const wtInRoot = await addWorktree('run-in-root', 'zs/in-root', { push: true });
  await addRunRecord('20261213-110100', {
    runId: 'run-in-root', collectedAt: now.toISOString(), delivery: 'push', branch: 'zs/in-root',
    terminalResult: { status: 'succeeded' },
  });

  const res = await cleanWorktrees(config, { apply: true, worktreesDir, runsRoot }, { env, clock: () => now });
  assert.equal(res.exitCode, 0);
  assert.equal(res.report.summary.removed, 1);
  assert.equal(await exists(wtInRoot), false);
  assert.equal(await exists(outsideWt), true);

  const escapeEntry = res.report.entries.find((e) => e.runId === 'run-escape');
  assert.equal(escapeEntry.withinRoot, false);
  assert.equal(escapeEntry.action, 'keep');
  assert.equal(escapeEntry.reason, 'gerçek yol kök klasör dışında');

  // Verify external stale worktree registration still exists (no git worktree prune).
  const listOut = await git(repoDir, ['worktree', 'list', '--porcelain']);
  assert.match(listOut, /external-stale/);
});

test('cleanWorktrees treats missing delivery as bilinmiyor and never removes it', async (t) => {
  const { worktreesDir, runsRoot, addWorktree, addRunRecord } = await setupFixture(t);
  const now = new Date('2026-12-13T20:00:00.000Z');
  const oldIso = new Date(now.getTime() - 30 * 86_400_000).toISOString();

  const wtMissingDelivery = await addWorktree('run-no-delivery', 'zs/no-delivery', { push: true });
  await addRunRecord('20261113-100000', {
    runId: 'run-no-delivery', collectedAt: oldIso,
    terminalResult: { status: 'succeeded' },
  });

  const res = await cleanWorktrees(
    config,
    { apply: true, olderThanDays: 0, forceDirty: true, worktreesDir, runsRoot },
    { env, clock: () => now },
  );
  assert.equal(res.exitCode, 0);
  assert.equal(res.report.summary.removed, 0);
  assert.equal(await exists(wtMissingDelivery), true);
  const entry = res.report.entries[0];
  assert.equal(entry.delivery, 'bilinmiyor');
  assert.equal(entry.action, 'keep');
  assert.equal(entry.reason, 'teslim bilgisi bilinmiyor');
});

test('cleanWorktrees compares raw unrounded ageDays against olderThanDays', async (t) => {
  const { worktreesDir, runsRoot, addWorktree, addRunRecord } = await setupFixture(t);
  const now = new Date('2026-12-13T20:00:00.000Z');
  const almostSevenDaysAgo = new Date(now.getTime() - 6.999 * 86_400_000).toISOString();

  const wtAlmost = await addWorktree('run-almost-7d', 'zs/almost-7d', { push: false });
  await addRunRecord('20261206-200126', {
    runId: 'run-almost-7d', collectedAt: almostSevenDaysAgo, delivery: 'none',
    terminalResult: { status: 'succeeded' },
  });

  const res = await cleanWorktrees(
    config,
    { apply: true, olderThanDays: 7, worktreesDir, runsRoot },
    { env, clock: () => now },
  );
  assert.equal(res.exitCode, 0);
  assert.equal(res.report.summary.removed, 0);
  assert.equal(await exists(wtAlmost), true);
  const entry = res.report.entries[0];
  assert.equal(entry.action, 'keep');
  assert.ok(entry.ageDays < 7 && entry.ageDays > 6.99);
  assert.equal(entry.reason, 'yaş yetersiz (6.99 < 7 gün)');
  assert.match(formatCleanReport(res.report, null), /yaş=7g/);
});

test('cleanWorktrees dry-run is read-only, writes log only with --log or --apply, and uses --no-optional-locks', async (t) => {
  const { worktreesDir, runsRoot, addWorktree, addRunRecord } = await setupFixture(t);
  const now = new Date('2026-12-13T20:00:00.000Z');

  await addWorktree('run-ro', 'zs/ro', { push: true });
  await addRunRecord('20261213-150000', {
    runId: 'run-ro', collectedAt: now.toISOString(), delivery: 'push', branch: 'zs/ro',
    terminalResult: { status: 'succeeded' },
  });

  const calls = [];
  const spyCapture = (program, args, options) => {
    calls.push({ program, args: [...args] });
    return captureProgram(program, args, options);
  };

  const beforeFiles = await readdir(runsRoot);
  const dry = await cleanWorktrees(config, { worktreesDir, runsRoot }, { env, clock: () => now, capture: spyCapture });
  const afterFiles = await readdir(runsRoot);

  assert.equal(dry.exitCode, 0);
  assert.equal(dry.logPath, null);
  assert.deepEqual(afterFiles, beforeFiles);
  assert.ok(calls.length > 0);
  for (const call of calls) {
    assert.equal(call.program, 'git');
    assert.equal(call.args[0], '--no-optional-locks');
    assert.ok(!call.args.includes('fetch'), 'must never call git fetch');
    assert.ok(!call.args.includes('prune'), 'must never call git worktree prune');
  }

  const dryLogged = await cleanWorktrees(config, { log: true, worktreesDir, runsRoot }, { env, clock: () => now });
  assert.equal(dryLogged.exitCode, 0);
  assert.ok(dryLogged.logPath);
  assert.equal(await exists(dryLogged.logPath), true);
  assert.equal(JSON.parse(await readFile(dryLogged.logPath, 'utf8')).mode, 'dry-run');
});
