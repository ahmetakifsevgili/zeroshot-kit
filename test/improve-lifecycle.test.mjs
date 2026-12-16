import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runImprove } from '../lib/improve.mjs';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'zs-improve-lifecycle-'));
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

function makeGitFake({ headSha = 'abc1234', currentBranch = 'main', calls = [] } = {}) {
  return async (args, cwd) => {
    calls.push({ args, cwd });
    const cmd = args[0];
    if (cmd === 'rev-parse' && args[1] === '--is-inside-work-tree') {
      return { stdout: 'true\n', stderr: '', exitCode: 0 };
    }
    if (cmd === 'rev-parse' && args[1] === '--abbrev-ref' && args[2] === 'HEAD') {
      return { stdout: `${currentBranch}\n`, stderr: '', exitCode: 0 };
    }
    if (cmd === 'rev-parse' && args[1] === 'HEAD') {
      return { stdout: `${headSha}\n`, stderr: '', exitCode: 0 };
    }
    if (cmd === 'status' && args[1] === '--porcelain') {
      return { stdout: '', stderr: '', exitCode: 0 };
    }
    if (cmd === 'diff') {
      return { stdout: ' scripts/kit.ps1 | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n', stderr: '', exitCode: 0 };
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  };
}

test('agent-kit target skips golden tests without calling runGoldenTests and does not reject', async () => {
  await withTempDir(async (dir) => {
    const targetDir = join(dir, 'agent-kit');
    const proposalPath = join(dir, 'proposal.json');
    await writeFile(proposalPath, JSON.stringify({ task: 'Improve agent-kit script' }), 'utf8');

    let goldenCalled = false;
    const ledgerEvents = [];
    const result = await runImprove(
      makeConfig(targetDir),
      { proposal: proposalPath, target: targetDir },
      {
        runsRoot: join(dir, 'runs'),
        archivePath: join(dir, 'runs', 'archive.jsonl'),
        env: {},
        appendLedgerEvent: async (event) => {
          ledgerEvents.push(event);
          return { ok: true };
        },
        runGit: makeGitFake(),
        runTests: async () => ({ pass: 10, fail: 0, exitCode: 0 }),
        prepareRoute: async () => ({ observedAt: new Date().toISOString(), quota: {} }),
        selectLanes: () => ({ workers: ['agy-neon'], reviewers: ['codex-sol'], reason: 'fake' }),
        runZeroshot: async () => ({ exitCode: 0, worktreePath: join(dir, 'wt-ak'), branch: 'zs/ak-1' }),
        runGoldenTests: async () => {
          goldenCalled = true;
          return { exitCode: 0, report: { verdict: 'pass', tasks: [] } };
        },
      },
    );

    assert.equal(goldenCalled, false);
    assert.equal(result.exitCode, 0);
    assert.equal(result.report.verdict, 'candidate');
    assert.equal(result.report.golden.verdict, 'skipped');
    assert.equal(result.report.golden.reason, 'altın set yalnız zeroshot-kit hedefinde anlamlı');
    assert.equal(result.report.reasons.length, 0);
    assert.equal(ledgerEvents.filter((e) => e.state === 'input_required').length, 1);
  });
});

test('zeroshot-kit target passes worktreePath to runGoldenTests', async () => {
  await withTempDir(async (dir) => {
    const targetDir = join(dir, 'zeroshot-kit');
    const worktreePath = join(dir, 'wt-zs');
    const proposalPath = join(dir, 'proposal.json');
    await writeFile(proposalPath, JSON.stringify({ task: 'Improve zeroshot-kit' }), 'utf8');

    const receivedWorktrees = [];
    const result = await runImprove(
      makeConfig(targetDir),
      { proposal: proposalPath, target: targetDir, goldenIds: ['num-clamp'], goldenRepeat: 1 },
      {
        runsRoot: join(dir, 'runs'),
        archivePath: join(dir, 'runs', 'archive.jsonl'),
        env: {},
        appendLedgerEvent: async () => ({ ok: true }),
        runGit: makeGitFake(),
        runTests: async () => ({ pass: 10, fail: 0, exitCode: 0 }),
        prepareRoute: async () => ({ observedAt: new Date().toISOString(), quota: {} }),
        selectLanes: () => ({ workers: ['agy-neon'], reviewers: ['codex-sol'], reason: 'fake' }),
        runZeroshot: async () => ({ exitCode: 0, worktreePath, branch: 'zs/zs-1' }),
        runGoldenTests: async (wt) => {
          receivedWorktrees.push(wt);
          return {
            exitCode: 0,
            report: {
              verdict: 'pass',
              tasks: [
                { id: 'num-clamp', critical: true, passK: 1, passed: true },
                { id: 'fix-duration', critical: true, passK: 1, passed: true },
              ],
            },
          };
        },
      },
    );

    assert.deepEqual(receivedWorktrees, [worktreePath]);
    assert.equal(result.exitCode, 0);
    assert.equal(result.report.verdict, 'candidate');
  });
});

test('defaultRunGoldenTests spawns candidate bin/zs-golden.mjs and fails closed on parse/start error', async () => {
  await withTempDir(async (dir) => {
    const targetDir = join(dir, 'zeroshot-kit');
    const proposalPath = join(dir, 'proposal.json');
    await writeFile(proposalPath, JSON.stringify({ task: 'Test candidate golden' }), 'utf8');

    // (a) Valid candidate golden CLI in worktree
    const goodWt = join(dir, 'wt-good');
    await mkdir(join(goodWt, 'bin'), { recursive: true });
    const fakeReportDir = join(goodWt, 'runs', 'golden-fake');
    await mkdir(fakeReportDir, { recursive: true });
    await writeFile(
      join(fakeReportDir, 'report.json'),
      JSON.stringify({
        verdict: 'pass',
        tasks: [
          { id: 'num-clamp', critical: true, passK: true, passed: true },
          { id: 'fix-duration', critical: true, passK: true, passed: true },
        ],
      }),
      'utf8',
    );
    await writeFile(
      join(goodWt, 'bin', 'zs-golden.mjs'),
      `console.log('Altın görev seti sonucu: pass');\nconsole.log('Rapor: runs/golden-fake');\n`,
      'utf8',
    );

    const okResult = await runImprove(
      makeConfig(targetDir),
      { proposal: proposalPath, target: targetDir, goldenIds: ['num-clamp'], goldenRepeat: 1 },
      {
        runsRoot: join(dir, 'runs-ok'),
        archivePath: join(dir, 'runs-ok', 'archive.jsonl'),
        env: {},
        appendLedgerEvent: async () => ({ ok: true }),
        runGit: makeGitFake(),
        runTests: async () => ({ pass: 10, fail: 0, exitCode: 0 }),
        prepareRoute: async () => ({ observedAt: new Date().toISOString(), quota: {} }),
        selectLanes: () => ({ workers: ['agy-neon'], reviewers: ['codex-sol'], reason: 'fake' }),
        runZeroshot: async () => ({ exitCode: 0, worktreePath: goodWt, branch: 'zs/good' }),
      },
    );
    assert.equal(okResult.exitCode, 0);
    assert.equal(okResult.report.verdict, 'candidate');

    // (b) Broken candidate worktree (missing bin/zs-golden.mjs) fails closed
    const badWt = join(dir, 'wt-bad');
    await mkdir(badWt, { recursive: true });
    const badResult = await runImprove(
      makeConfig(targetDir),
      { proposal: proposalPath, target: targetDir, goldenIds: ['num-clamp'], goldenRepeat: 1 },
      {
        runsRoot: join(dir, 'runs-bad'),
        archivePath: join(dir, 'runs-bad', 'archive.jsonl'),
        env: {},
        appendLedgerEvent: async () => ({ ok: true }),
        runGit: makeGitFake(),
        runTests: async () => ({ pass: 10, fail: 0, exitCode: 0 }),
        prepareRoute: async () => ({ observedAt: new Date().toISOString(), quota: {} }),
        selectLanes: () => ({ workers: ['agy-neon'], reviewers: ['codex-sol'], reason: 'fake' }),
        runZeroshot: async () => ({ exitCode: 0, worktreePath: badWt, branch: 'zs/bad' }),
      },
    );
    assert.equal(badResult.exitCode, 1);
    assert.equal(badResult.report.verdict, 'rejected');
    assert.ok(badResult.report.reasons.some((r) => r.startsWith('Altın set aday kodla çalıştırılamadı: ')));
  });
});

test('runZeroshot exception emits exactly one final failed ledger event and rethrows', async () => {
  await withTempDir(async (dir) => {
    const targetDir = join(dir, 'agent-kit');
    const proposalPath = join(dir, 'proposal.json');
    await writeFile(proposalPath, JSON.stringify({ task: 'Throw in runZeroshot' }), 'utf8');

    const ledgerEvents = [];
    const longMsg = `patladi ${'x'.repeat(250)}`;
    await assert.rejects(
      () => runImprove(
        makeConfig(targetDir),
        { proposal: proposalPath, target: targetDir },
        {
          runsRoot: join(dir, 'runs'),
          archivePath: join(dir, 'runs', 'archive.jsonl'),
          env: {},
          appendLedgerEvent: async (event) => {
            ledgerEvents.push(event);
            return { ok: true };
          },
          runGit: makeGitFake(),
          runTests: async () => ({ pass: 5, fail: 0, exitCode: 0 }),
          prepareRoute: async () => ({ observedAt: new Date().toISOString(), quota: {} }),
          selectLanes: () => ({ workers: ['agy-neon'], reviewers: ['codex-sol'], reason: 'fake' }),
          runZeroshot: async () => {
            throw new Error(longMsg);
          },
        },
      ),
      /patladi/,
    );

    const failedEvents = ledgerEvents.filter((e) => e.state === 'failed');
    assert.equal(failedEvents.length, 1);
    assert.ok(typeof failedEvents[0].summary === 'string' && failedEvents[0].summary.length > 0);
    assert.ok(failedEvents[0].summary.length <= 200);
    assert.deepEqual(
      ledgerEvents.map((e) => e.state),
      ['submitted', 'working', 'failed'],
    );
  });
});

test('rejected verdict without --keep deletes zeroshot branch with git branch -D', async () => {
  await withTempDir(async (dir) => {
    const targetDir = join(dir, 'agent-kit');
    const proposalPath = join(dir, 'proposal.json');
    await writeFile(proposalPath, JSON.stringify({ task: 'Rejected branch cleanup' }), 'utf8');

    const gitCalls = [];
    let testCall = 0;
    const result = await runImprove(
      makeConfig(targetDir),
      { proposal: proposalPath, target: targetDir, keep: false },
      {
        runsRoot: join(dir, 'runs'),
        archivePath: join(dir, 'runs', 'archive.jsonl'),
        env: {},
        appendLedgerEvent: async () => ({ ok: true }),
        runGit: makeGitFake({ currentBranch: 'main', calls: gitCalls }),
        runTests: async () => {
          testCall += 1;
          return testCall === 1
            ? { pass: 5, fail: 0, exitCode: 0 }
            : { pass: 4, fail: 1, exitCode: 1 };
        },
        prepareRoute: async () => ({ observedAt: new Date().toISOString(), quota: {} }),
        selectLanes: () => ({ workers: ['agy-neon'], reviewers: ['codex-sol'], reason: 'fake' }),
        runZeroshot: async () => ({ exitCode: 0, worktreePath: join(dir, 'wt-rej'), branch: 'zs/rejected-1' }),
      },
    );

    assert.equal(result.exitCode, 1);
    assert.equal(result.report.verdict, 'rejected');
    assert.ok(
      gitCalls.some((c) => c.args[0] === 'branch' && c.args[1] === '-D' && c.args[2] === 'zs/rejected-1'),
      'expected git branch -D zs/rejected-1',
    );
  });
});

test('rejected verdict does not delete main, master, current branch, or when --keep is set', async () => {
  await withTempDir(async (dir) => {
    const targetDir = join(dir, 'agent-kit');
    const proposalPath = join(dir, 'proposal.json');
    await writeFile(proposalPath, JSON.stringify({ task: 'Protected branch check' }), 'utf8');

    for (const { branch, currentBranch, keep } of [
      { branch: 'main', currentBranch: 'dev', keep: false },
      { branch: 'master', currentBranch: 'dev', keep: false },
      { branch: 'zs/current', currentBranch: 'zs/current', keep: false },
      { branch: 'zs/kept', currentBranch: 'main', keep: true },
    ]) {
      const gitCalls = [];
      let testCall = 0;
      const result = await runImprove(
        makeConfig(targetDir),
        { proposal: proposalPath, target: targetDir, keep },
        {
          runsRoot: join(dir, 'runs'),
          archivePath: join(dir, 'runs', 'archive.jsonl'),
          env: {},
          appendLedgerEvent: async () => ({ ok: true }),
          runGit: makeGitFake({ currentBranch, calls: gitCalls }),
          runTests: async () => {
            testCall += 1;
            return testCall === 1
              ? { pass: 5, fail: 0, exitCode: 0 }
              : { pass: 4, fail: 1, exitCode: 1 };
          },
          prepareRoute: async () => ({ observedAt: new Date().toISOString(), quota: {} }),
          selectLanes: () => ({ workers: ['agy-neon'], reviewers: ['codex-sol'], reason: 'fake' }),
          runZeroshot: async () => ({ exitCode: 0, worktreePath: join(dir, 'wt-prot'), branch }),
        },
      );
      assert.equal(result.report.verdict, 'rejected');
      assert.equal(
        gitCalls.some((c) => c.args[0] === 'branch' && c.args[1] === '-D'),
        false,
        `must not delete branch=${branch} current=${currentBranch} keep=${keep}`,
      );
    }
  });
});
