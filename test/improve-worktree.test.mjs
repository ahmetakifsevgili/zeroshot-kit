import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runImprove } from '../lib/improve.mjs';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'zs-improve-wt-test-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeConfig(targetDir, stateDir) {
  return {
    extraPath: [],
    improveTargets: [targetDir],
    zeroshotStateDir: stateDir,
    lanes: [
      { id: 'agy-neon', enabled: true, roles: ['worker', 'reviewer'] },
      { id: 'codex-sol', enabled: true, roles: ['worker', 'reviewer'] },
    ],
  };
}

function assertNeverMutatedGit(gitCalls) {
  for (const call of gitCalls) {
    const sub = call.args[0];
    assert.notEqual(sub, 'add', 'git add must never be called');
    assert.notEqual(sub, 'commit', 'git commit must never be called');
    assert.notEqual(sub, 'merge', 'git merge must never be called');
    assert.notEqual(sub, 'push', 'git push must never be called');
    if (sub === 'checkout') {
      const target = call.args[1];
      assert.ok(target !== 'main' && target !== 'master', 'git checkout main/master must never be called');
    }
  }
}

test('runImprove locates worktree from runId, uses working-tree diff, and prints add/commit/merge commands', async () => {
  await withTempDir(async (dir) => {
    const targetDir = join(dir, 'zeroshot-kit');
    const stateDir = join(dir, 'state');
    const runId = 'run-uuid-42';
    const expectedWorktree = join(`${stateDir}-worktrees`, runId);
    await mkdir(expectedWorktree, { recursive: true });

    const proposalPath = join(dir, 'proposal.json');
    await writeFile(proposalPath, JSON.stringify({ title: 'Improve gate', task: 'Fix gate' }), 'utf8');

    const runsRoot = join(dir, 'runs');
    const archivePath = join(runsRoot, 'improve-archive.jsonl');
    const ledgerPath = join(dir, 'ledger.jsonl');
    const gitCalls = [];
    const testCwds = [];

    const runGit = async (args, cwd) => {
      gitCalls.push({ args, cwd });
      const cmd = args[0];
      if (cmd === 'rev-parse' && args[1] === '--is-inside-work-tree') {
        return { stdout: 'true\n', stderr: '', exitCode: 0 };
      }
      if (cmd === 'rev-parse' && args[1] === '--abbrev-ref' && args[2] === 'HEAD') {
        return { stdout: 'zs/run-uuid-42\n', stderr: '', exitCode: 0 };
      }
      if (cmd === 'rev-parse' && args[1] === 'HEAD') {
        return { stdout: 'base1234\n', stderr: '', exitCode: 0 };
      }
      if (cmd === 'status' && args[1] === '--porcelain') {
        return { stdout: cwd === expectedWorktree ? '?? lib/new-file.mjs\n' : '', stderr: '', exitCode: 0 };
      }
      if (cmd === 'diff') {
        return { stdout: ' lib/improve.mjs | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    };

    const result = await runImprove(
      makeConfig(targetDir, stateDir),
      { proposal: proposalPath, target: targetDir, goldenIds: ['num-clamp'], goldenRepeat: 1 },
      {
        runsRoot,
        archivePath,
        env: { TEAM_LEDGER: ledgerPath },
        runGit,
        runTests: async (_cmd, cwd) => {
          testCwds.push(cwd);
          return { pass: 10, fail: 0, exitCode: 0 };
        },
        prepareRoute: async () => ({ observedAt: new Date().toISOString(), quota: {} }),
        selectLanes: () => ({ workers: ['agy-neon'], reviewers: ['codex-sol'], reason: 'mock' }),
        runZeroshot: async () => ({
          exitCode: 0,
          runId,
          terminalResult: { status: 'succeeded', output: {} },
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
    assert.equal(result.report.worktree, expectedWorktree);
    assert.equal(result.report.branch, 'zs/run-uuid-42');
    assert.equal(testCwds[1], expectedWorktree);
    assertNeverMutatedGit(gitCalls);

    const diffCall = gitCalls.find((c) => c.args[0] === 'diff');
    assert.ok(diffCall);
    assert.deepEqual(diffCall.args, ['diff', '--stat', 'base1234']);
    assert.match(result.report.diff_stat, /Untracked files: 1/);

    const reportMd = await readFile(join(result.reportDir, 'report.md'), 'utf8');
    // audit 2026-12-14: commands are shell-quoted (single quotes) in the bash block of the report
    const addCmd = `git -C '${expectedWorktree}' add -A`;
    const commitCmd = `git -C '${expectedWorktree}' commit -m 'Improve gate'`;
    const mergeCmd = `git -C '${targetDir}' merge --no-ff 'zs/run-uuid-42'`;
    const addIdx = reportMd.indexOf(addCmd);
    const commitIdx = reportMd.indexOf(commitCmd);
    const mergeIdx = reportMd.indexOf(mergeCmd);
    assert.ok(addIdx !== -1, 'report.md must contain git add -A');
    assert.ok(commitIdx > addIdx, 'report.md must contain git commit after git add');
    assert.ok(mergeIdx > commitIdx, 'report.md must contain git merge after git commit');
  });
});
