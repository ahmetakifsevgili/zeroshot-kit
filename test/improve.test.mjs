import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ImproveUsageError, runImprove } from '../lib/improve.mjs';
import { main as runImproveCli } from '../bin/zs-improve.mjs';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'zs-improve-test-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeConfig(targetDir) {
  return {
    extraPath: [],
    improveTargets: [targetDir],
    lanes: [
      { id: 'agy-neon', enabled: true, roles: ['worker', 'reviewer'] },
      { id: 'codex-sol', enabled: true, roles: ['worker', 'reviewer'] },
    ],
  };
}

function makeGitMock({ dirty = false, headSha = 'abc1234', calls = [] } = {}) {
  return async (args, cwd) => {
    calls.push({ args, cwd });
    const cmd = args[0];
    if (cmd === 'rev-parse' && args[1] === '--is-inside-work-tree') {
      return { stdout: 'true\n', stderr: '', exitCode: 0 };
    }
    if (cmd === 'status' && args[1] === '--porcelain') {
      return { stdout: dirty ? ' M lib/improve.mjs\n' : '', stderr: '', exitCode: 0 };
    }
    if (cmd === 'rev-parse' && args[1] === 'HEAD') {
      return { stdout: `${headSha}\n`, stderr: '', exitCode: 0 };
    }
    if (cmd === 'diff') {
      return { stdout: ' lib/foo.mjs | 4 ++--\n 1 file changed, 2 insertions(+), 2 deletions(-)\n', stderr: '', exitCode: 0 };
    }
    if (cmd === 'worktree') {
      return { stdout: '', stderr: '', exitCode: 0 };
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  };
}

function assertNeverMerged(gitCalls) {
  for (const call of gitCalls) {
    const sub = call.args[0];
    assert.notEqual(sub, 'merge', 'git merge must never be called');
    assert.notEqual(sub, 'push', 'git push must never be called');
    if (sub === 'checkout') {
      const target = call.args[1];
      assert.ok(target !== 'main' && target !== 'master', 'git checkout main/master must never be called');
    }
  }
}

test('runImprove refuses unknown target, dirty tree, and missing input', async () => {
  await withTempDir(async (dir) => {
    const targetDir = join(dir, 'zeroshot-kit');
    const proposalPath = join(dir, 'proposal.json');
    await writeFile(proposalPath, JSON.stringify({ task: 'Improve something' }), 'utf8');

    const config = makeConfig(targetDir);

    // Unknown target
    await assert.rejects(
      () => runImprove(config, { proposal: proposalPath, target: join(dir, 'other-repo') }, {
        runGit: makeGitMock(),
      }),
      ImproveUsageError,
    );

    // Dirty tree
    await assert.rejects(
      () => runImprove(config, { proposal: proposalPath, target: targetDir }, {
        runGit: makeGitMock({ dirty: true }),
      }),
      ImproveUsageError,
    );

    // Missing input
    await assert.rejects(
      () => runImprove(config, { proposal: join(dir, 'missing.json'), target: targetDir }, {
        runGit: makeGitMock(),
      }),
      ImproveUsageError,
    );
  });
});

test('runImprove candidate path writes report, archive, ledger, and never merges', async () => {
  await withTempDir(async (dir) => {
    const targetDir = join(dir, 'zeroshot-kit');
    const proposalPath = join(dir, 'proposal.json');
    await writeFile(proposalPath, JSON.stringify({ task: 'Improve foo' }), 'utf8');
    await writeFile(`${proposalPath}.meta.json`, JSON.stringify({ proposal_id: 'P-001', scope_sha256: 'deadbeef' }), 'utf8');

    const ledgerPath = join(dir, 'ledger.jsonl');
    const runsRoot = join(dir, 'runs');
    const archivePath = join(runsRoot, 'improve-archive.jsonl');
    const gitCalls = [];

    let testCall = 0;
    const result = await runImprove(
      makeConfig(targetDir),
      { proposal: proposalPath, target: targetDir, goldenIds: ['num-clamp'], goldenRepeat: 1 },
      {
        runsRoot,
        archivePath,
        env: { TEAM_LEDGER: ledgerPath },
        runGit: makeGitMock({ calls: gitCalls }),
        runTests: async () => {
          testCall += 1;
          return { pass: testCall === 1 ? 10 : 12, fail: 0, exitCode: 0 };
        },
        prepareRoute: async () => ({ observedAt: new Date().toISOString(), quota: {} }),
        selectLanes: () => ({ workers: ['agy-neon'], reviewers: ['codex-sol'], reason: 'mock' }),
        runZeroshot: async () => ({
          exitCode: 0,
          worktreePath: join(dir, 'wt-1'),
          branch: 'zs/improve-p001',
        }),
        runGoldenTests: async () => ({
          exitCode: 0,
          report: {
            verdict: 'pass',
            // audit 2026-12-14: every critical manifest task (num-clamp, fix-duration) must report pass^k
            tasks: [
              { id: 'num-clamp', critical: true, passK: 1, passed: true },
              { id: 'fix-duration', critical: true, passK: 1, passed: true },
            ],
          },
        }),
      },
    );

    assert.equal(result.exitCode, 0);
    assert.equal(result.report.verdict, 'candidate');
    assertNeverMerged(gitCalls);

    const reportMd = await readFile(join(result.reportDir, 'report.md'), 'utf8');
    // audit 2026-12-14: merge branch is shell-quoted in the report
    assert.match(reportMd, /git -C .* merge --no-ff 'zs\/improve-p001'/);

    const archiveRaw = await readFile(archivePath, 'utf8');
    const archiveLines = archiveRaw.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(archiveLines.length, 1);
    assert.equal(archiveLines[0].proposal_id, 'P-001');
    assert.equal(archiveLines[0].verdict, 'candidate');

    const ledgerRaw = await readFile(ledgerPath, 'utf8');
    const events = ledgerRaw.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(events.length, 3);
    assert.equal(events[0].source, 'improve');
    assert.equal(events[0].state, 'submitted');
    assert.equal(events[1].state, 'working');
    assert.equal(events[2].state, 'input_required');
    assert.equal(events[2].needs, 'sahip birlestirme onayi');
  });
});

test('runImprove rejects on test regression and on golden failure', async () => {
  await withTempDir(async (dir) => {
    const targetDir = join(dir, 'zeroshot-kit');
    const proposalPath = join(dir, 'proposal.json');
    await writeFile(proposalPath, JSON.stringify({ task: 'Improve bar' }), 'utf8');

    const runsRoot = join(dir, 'runs');
    const archivePath = join(runsRoot, 'improve-archive.jsonl');
    const ledgerPath = join(dir, 'ledger.jsonl');

    // 1. Test regression
    let testCall = 0;
    const regResult = await runImprove(
      makeConfig(targetDir),
      { proposal: proposalPath, target: targetDir },
      {
        runsRoot,
        archivePath,
        env: { TEAM_LEDGER: ledgerPath },
        runGit: makeGitMock(),
        runTests: async () => {
          testCall += 1;
          return { pass: testCall === 1 ? 10 : 8, fail: 0, exitCode: 0 };
        },
        prepareRoute: async () => ({ observedAt: new Date().toISOString(), quota: {} }),
        selectLanes: () => ({ workers: ['agy-neon'], reviewers: ['codex-sol'], reason: 'mock' }),
        runZeroshot: async () => ({ exitCode: 0, worktreePath: join(dir, 'wt-reg'), branch: 'zs/reg' }),
        runGoldenTests: async () => ({
          exitCode: 0,
          report: { verdict: 'pass', tasks: [{ id: 'num-clamp', critical: true, passK: 1, passed: true }] },
        }),
      },
    );
    assert.equal(regResult.exitCode, 1);
    assert.equal(regResult.report.verdict, 'rejected');
    assert.ok(regResult.report.reasons.some((r) => r.includes('gerileme')));

    // 2. Golden failure
    const goldenFailResult = await runImprove(
      makeConfig(targetDir),
      { proposal: proposalPath, target: targetDir },
      {
        runsRoot,
        archivePath,
        env: { TEAM_LEDGER: ledgerPath },
        runGit: makeGitMock(),
        runTests: async () => ({ pass: 10, fail: 0, exitCode: 0 }),
        prepareRoute: async () => ({ observedAt: new Date().toISOString(), quota: {} }),
        selectLanes: () => ({ workers: ['agy-neon'], reviewers: ['codex-sol'], reason: 'mock' }),
        runZeroshot: async () => ({ exitCode: 0, worktreePath: join(dir, 'wt-gold'), branch: 'zs/gold' }),
        runGoldenTests: async () => ({
          exitCode: 1,
          report: { verdict: 'fail', tasks: [{ id: 'num-clamp', critical: true, passK: 0, passed: false }] },
        }),
      },
    );
    assert.equal(goldenFailResult.exitCode, 1);
    assert.equal(goldenFailResult.report.verdict, 'rejected');
    assert.ok(goldenFailResult.report.reasons.some((r) => r.includes('Altın görev setinde')));
  });
});

import { formatImproveReportMarkdown, parseTestCounts } from '../lib/improve.mjs';

test('parseTestCounts returns null (unknown) when summary cannot be parsed', () => {
  assert.deepEqual(parseTestCounts('all good', '', 0), { pass: null, fail: null, exitCode: 0 });
  assert.deepEqual(parseTestCounts('boom', 'err', 1), { pass: null, fail: null, exitCode: 1 });
});

test('runImprove refuses with exit 2 (baseline kirmizi) when baseline fails and isolates baseline in detached worktree', async () => {
  await withTempDir(async (dir) => {
    const targetDir = join(dir, 'zeroshot-kit');
    const proposalPath = join(dir, 'proposal.json');
    await writeFile(proposalPath, JSON.stringify({ task: 'Improve bar' }), 'utf8');

    const gitCalls = [];
    const testCwds = [];
    let zsCalled = false;

    const result = await runImprove(
      makeConfig(targetDir),
      { proposal: proposalPath, target: targetDir },
      {
        runsRoot: join(dir, 'runs'),
        archivePath: join(dir, 'runs', 'archive.jsonl'),
        env: { TEAM_LEDGER: join(dir, 'ledger.jsonl') },
        runGit: makeGitMock({ calls: gitCalls }),
        runTests: async (_cmd, cwd) => {
          testCwds.push(cwd);
          return { pass: 5, fail: 1, exitCode: 1 };
        },
        runZeroshot: async () => {
          zsCalled = true;
          return { exitCode: 0 };
        },
      },
    );

    assert.equal(result.exitCode, 2);
    assert.equal(result.reason, 'baseline kirmizi');
    assert.equal(zsCalled, false);
    assert.equal(testCwds.length, 1);
    assert.notEqual(testCwds[0], targetDir);
    assert.ok(gitCalls.some((c) => c.args[0] === 'worktree' && c.args[1] === 'add' && c.args[2] === '--detach'));
    assert.ok(gitCalls.some((c) => c.args[0] === 'worktree' && c.args[1] === 'remove' && c.args[2] === '--force'));
  });
});

test('runImprove rejects when test counts are unknown (null)', async () => {
  await withTempDir(async (dir) => {
    const targetDir = join(dir, 'zeroshot-kit');
    const proposalPath = join(dir, 'proposal.json');
    await writeFile(proposalPath, JSON.stringify({ task: 'Improve baz' }), 'utf8');

    const result = await runImprove(
      makeConfig(targetDir),
      { proposal: proposalPath, target: targetDir },
      {
        runsRoot: join(dir, 'runs'),
        archivePath: join(dir, 'runs', 'archive.jsonl'),
        env: { TEAM_LEDGER: join(dir, 'ledger.jsonl') },
        runGit: makeGitMock(),
        runTests: async () => ({ pass: null, fail: null, exitCode: 0 }),
        prepareRoute: async () => ({ observedAt: new Date().toISOString(), quota: {} }),
        selectLanes: () => ({ workers: ['agy-neon'], reviewers: ['codex-sol'], reason: 'mock' }),
        runZeroshot: async () => ({ exitCode: 0, worktreePath: join(dir, 'wt-1'), branch: 'zs/b1' }),
        runGoldenTests: async (_wt, _cfg, opts) => ({
          exitCode: 0,
          report: {
            verdict: 'pass',
            tasks: (opts.ids ?? []).map((id) => ({ id, critical: true, passK: true, passed: true })),
          },
        }),
      },
    );

    assert.equal(result.exitCode, 1);
    assert.equal(result.report.verdict, 'rejected');
    assert.ok(result.report.reasons.some((r) => r.includes('unknown')));
  });
});

test('formatImproveReportMarkdown quotes PowerShell and bash commands safely without newlines', () => {
  const md = formatImproveReportMarkdown({
    verdict: 'candidate',
    target: "C:\\repo\\it's here",
    proposal_id: 'P-99',
    base_sha: 'abc1234',
    branch: 'zs/p99',
    worktree: "C:\\wt\\it's here",
    ts: '2026-12-14T00:00:00.000Z',
    title: "Fix $(whoami) `id` 'single' \"double\"\nnextline",
    tests_before: { pass: 1, fail: 0, exitCode: 0 },
    tests_after: { pass: 2, fail: 0, exitCode: 0 },
  });

  // PowerShell single-quote escaping: embedded ' doubled, newlines stripped
  assert.ok(md.includes("git -C 'C:\\wt\\it''s here' commit -m 'Fix $(whoami) `id` ''single'' \"double\" nextline'"));
  // Bash single-quote escaping: embedded ' escaped as '\''
  assert.ok(md.includes("git -C 'C:\\wt\\it'\\''s here' commit -m 'Fix $(whoami) `id` '\\''single'\\'' \"double\" nextline'"));
});

test('zs-improve CLI exits 2 without TypeError when runImprove returns early without report', async (t) => {
  const errors = [];
  t.mock.method(console, 'error', (msg) => errors.push(msg));
  const exitCode = await runImproveCli(
    ['--proposal', 'p.json', '--target', 'repo'],
    {
      readConfig: async () => ({ lanes: [] }),
      runImprove: async () => ({ exitCode: 2, reason: 'baseline kirmizi' }),
    },
  );
  assert.equal(exitCode, 2);
  assert.deepEqual(errors, ['baseline kirmizi']);
});
