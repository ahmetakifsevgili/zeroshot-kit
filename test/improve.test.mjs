import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ImproveUsageError, runImprove } from '../lib/improve.mjs';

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
            tasks: [{ id: 'num-clamp', critical: true, passK: 1, passed: true }],
          },
        }),
      },
    );

    assert.equal(result.exitCode, 0);
    assert.equal(result.report.verdict, 'candidate');
    assertNeverMerged(gitCalls);

    const reportMd = await readFile(join(result.reportDir, 'report.md'), 'utf8');
    assert.match(reportMd, /git -C .* merge --no-ff zs\/improve-p001/);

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
