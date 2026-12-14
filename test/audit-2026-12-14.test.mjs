import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatImproveReportMarkdown, runImprove } from '../lib/improve.mjs';

// audit 2026-12-14: regression coverage for the audit fixes, kept apart from the pre-audit test files.

test('audit 2026-12-14: candidate report shell-quotes the merge command', () => {
  const md = formatImproveReportMarkdown({
    verdict: 'candidate',
    target: '/repo/zk',
    proposal_id: 'P-1',
    base_sha: 'abc1234',
    branch: 'zs/p1',
    worktree: '/wt/a',
    ts: '2026-12-14T00:00:00.000Z',
    title: 'Improve gate',
    tests_before: { pass: 1, fail: 0, exitCode: 0 },
    tests_after: { pass: 2, fail: 0, exitCode: 0 },
  });
  assert.ok(md.includes("git -C '/repo/zk' merge --no-ff 'zs/p1'"));
});

test('audit 2026-12-14: a missing manifest critical task rejects the candidate', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zs-improve-audit-test-'));
  try {
    const targetDir = join(dir, 'zeroshot-kit');
    const proposalPath = join(dir, 'proposal.json');
    await writeFile(proposalPath, JSON.stringify({ task: 'Improve critical coverage' }), 'utf8');
    const runGit = async (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') return { stdout: 'true\n', stderr: '', exitCode: 0 };
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { stdout: 'abc1234\n', stderr: '', exitCode: 0 };
      if (args[0] === 'status') return { stdout: '', stderr: '', exitCode: 0 };
      return { stdout: '', stderr: '', exitCode: 0 };
    };
    const result = await runImprove(
      {
        extraPath: [],
        improveTargets: [targetDir],
        lanes: [
          { id: 'agy-neon', enabled: true, roles: ['worker', 'reviewer'] },
          { id: 'codex-sol', enabled: true, roles: ['worker', 'reviewer'] },
        ],
      },
      { proposal: proposalPath, target: targetDir, goldenIds: ['num-clamp'], goldenRepeat: 1 },
      {
        runsRoot: join(dir, 'runs'),
        archivePath: join(dir, 'runs', 'archive.jsonl'),
        env: { TEAM_LEDGER: join(dir, 'ledger.jsonl') },
        runGit,
        runTests: async () => ({ pass: 10, fail: 0, exitCode: 0 }),
        prepareRoute: async () => ({ observedAt: new Date().toISOString(), quota: {} }),
        selectLanes: () => ({ workers: ['agy-neon'], reviewers: ['codex-sol'], reason: 'mock' }),
        runZeroshot: async () => ({ exitCode: 0, worktreePath: join(dir, 'wt-crit'), branch: 'zs/crit' }),
        // Reports only num-clamp; fix-duration is also critical in the manifest and is missing here.
        runGoldenTests: async () => ({
          exitCode: 0,
          report: { verdict: 'pass', tasks: [{ id: 'num-clamp', critical: true, passK: 1, passed: true }] },
        }),
      },
    );
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.verdict, 'rejected');
    assert.ok(result.report.reasons.some((r) => r.includes('kritik')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
