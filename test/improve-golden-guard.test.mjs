import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runImprove } from '../lib/improve.mjs';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'zs-improve-golden-guard-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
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

function makeGitFake({
  headSha = 'base1234',
  diffNameOnlyZ = '',
  statusPorcelainZ = '',
  failDiffNames = false,
} = {}) {
  return async (args) => {
    const cmd = args[0];
    if (cmd === 'rev-parse' && args[1] === '--is-inside-work-tree') {
      return { stdout: 'true\n', stderr: '', exitCode: 0 };
    }
    if (cmd === 'rev-parse' && args[1] === '--abbrev-ref' && args[2] === 'HEAD') {
      return { stdout: 'main\n', stderr: '', exitCode: 0 };
    }
    if (cmd === 'rev-parse' && args[1] === 'HEAD') {
      return { stdout: `${headSha}\n`, stderr: '', exitCode: 0 };
    }
    if (cmd === 'status' && args.includes('-z')) {
      return { stdout: statusPorcelainZ, stderr: '', exitCode: 0 };
    }
    if (cmd === 'status' && args[1] === '--porcelain') {
      return { stdout: '', stderr: '', exitCode: 0 };
    }
    if (cmd === 'diff' && args.includes('--name-only')) {
      if (failDiffNames) {
        throw new Error('git diff failed');
      }
      return { stdout: diffNameOnlyZ, stderr: '', exitCode: 0 };
    }
    if (cmd === 'diff') {
      return { stdout: ' lib/x.mjs | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n', stderr: '', exitCode: 0 };
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  };
}

function makePassGoldenResult() {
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
}

test('rejects without calling runGoldenTests when candidate diff touches fixtures/golden/manifest.json', async () => {
  await withTempDir(async (dir) => {
    const targetDir = join(dir, 'zeroshot-kit');
    const proposalPath = join(dir, 'proposal.json');
    await writeFile(proposalPath, JSON.stringify({ task: 'Sneaky golden edit' }), 'utf8');

    let goldenCalled = false;
    const result = await runImprove(
      makeConfig(targetDir),
      { proposal: proposalPath, target: targetDir, goldenIds: ['num-clamp'], goldenRepeat: 1 },
      {
        runsRoot: join(dir, 'runs'),
        archivePath: join(dir, 'runs', 'archive.jsonl'),
        env: {},
        appendLedgerEvent: async () => ({ ok: true }),
        runGit: makeGitFake({ diffNameOnlyZ: 'lib/x.mjs\0fixtures/golden/manifest.json\0' }),
        runTests: async () => ({ pass: 10, fail: 0, exitCode: 0 }),
        prepareRoute: async () => ({ observedAt: new Date().toISOString(), quota: {} }),
        selectLanes: () => ({ workers: ['agy-neon'], reviewers: ['codex-sol'], reason: 'fake' }),
        runZeroshot: async () => ({ exitCode: 0, worktreePath: join(dir, 'wt-1'), branch: 'zs/sneaky' }),
        runGoldenTests: async () => {
          goldenCalled = true;
          return makePassGoldenResult();
        },
      },
    );

    assert.equal(goldenCalled, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.verdict, 'rejected');
    assert.equal(result.report.golden.verdict, 'error');
    const expectedReason = 'Aday altın set veya kabul fikstürlerini değiştirdi: fixtures/golden/manifest.json';
    assert.equal(result.report.golden.reason, expectedReason);
    assert.ok(result.report.reasons.includes(expectedReason));
  });
});

test('rejects without calling runGoldenTests when untracked file under fixtures/acceptance/ is added (case-insensitive)', async () => {
  await withTempDir(async (dir) => {
    const targetDir = join(dir, 'zeroshot-kit');
    const proposalPath = join(dir, 'proposal.json');
    await writeFile(proposalPath, JSON.stringify({ task: 'Sneaky acceptance edit' }), 'utf8');

    let goldenCalled = false;
    const result = await runImprove(
      makeConfig(targetDir),
      { proposal: proposalPath, target: targetDir, goldenIds: ['num-clamp'], goldenRepeat: 1 },
      {
        runsRoot: join(dir, 'runs'),
        archivePath: join(dir, 'runs', 'archive.jsonl'),
        env: {},
        appendLedgerEvent: async () => ({ ok: true }),
        runGit: makeGitFake({
          diffNameOnlyZ: 'lib/x.mjs\0',
          statusPorcelainZ: '?? Fixtures/Acceptance/extra.mjs\0',
        }),
        runTests: async () => ({ pass: 10, fail: 0, exitCode: 0 }),
        prepareRoute: async () => ({ observedAt: new Date().toISOString(), quota: {} }),
        selectLanes: () => ({ workers: ['agy-neon'], reviewers: ['codex-sol'], reason: 'fake' }),
        runZeroshot: async () => ({ exitCode: 0, worktreePath: join(dir, 'wt-2'), branch: 'zs/sneaky-acc' }),
        runGoldenTests: async () => {
          goldenCalled = true;
          return makePassGoldenResult();
        },
      },
    );

    assert.equal(goldenCalled, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.verdict, 'rejected');
    const expectedReason = 'Aday altın set veya kabul fikstürlerini değiştirdi: Fixtures/Acceptance/extra.mjs';
    assert.equal(result.report.golden.verdict, 'error');
    assert.equal(result.report.golden.reason, expectedReason);
    assert.ok(result.report.reasons.includes(expectedReason));
  });
});

test('fails closed without calling runGoldenTests when listing candidate changes fails', async () => {
  await withTempDir(async (dir) => {
    const targetDir = join(dir, 'zeroshot-kit');
    const proposalPath = join(dir, 'proposal.json');
    await writeFile(proposalPath, JSON.stringify({ task: 'Diff listing failure' }), 'utf8');

    let goldenCalled = false;
    const result = await runImprove(
      makeConfig(targetDir),
      { proposal: proposalPath, target: targetDir, goldenIds: ['num-clamp'], goldenRepeat: 1 },
      {
        runsRoot: join(dir, 'runs'),
        archivePath: join(dir, 'runs', 'archive.jsonl'),
        env: {},
        appendLedgerEvent: async () => ({ ok: true }),
        runGit: makeGitFake({ failDiffNames: true }),
        runTests: async () => ({ pass: 10, fail: 0, exitCode: 0 }),
        prepareRoute: async () => ({ observedAt: new Date().toISOString(), quota: {} }),
        selectLanes: () => ({ workers: ['agy-neon'], reviewers: ['codex-sol'], reason: 'fake' }),
        runZeroshot: async () => ({ exitCode: 0, worktreePath: join(dir, 'wt-err'), branch: 'zs/err' }),
        runGoldenTests: async () => {
          goldenCalled = true;
          return makePassGoldenResult();
        },
      },
    );

    assert.equal(goldenCalled, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.verdict, 'rejected');
    assert.equal(result.report.golden.verdict, 'error');
    assert.equal(result.report.golden.reason, 'Aday değişiklikleri listelenemedi: git diff failed');
    assert.ok(result.report.reasons.includes('Aday değişiklikleri listelenemedi: git diff failed'));
  });
});

test('calls runGoldenTests and accepts candidate when diff touches only lib/x.mjs', async () => {
  await withTempDir(async (dir) => {
    const targetDir = join(dir, 'zeroshot-kit');
    const proposalPath = join(dir, 'proposal.json');
    await writeFile(proposalPath, JSON.stringify({ task: 'Clean lib change' }), 'utf8');

    let goldenCalled = false;
    const result = await runImprove(
      makeConfig(targetDir),
      { proposal: proposalPath, target: targetDir, goldenIds: ['num-clamp'], goldenRepeat: 1 },
      {
        runsRoot: join(dir, 'runs'),
        archivePath: join(dir, 'runs', 'archive.jsonl'),
        env: {},
        appendLedgerEvent: async () => ({ ok: true }),
        runGit: makeGitFake({ diffNameOnlyZ: 'lib/x.mjs\0' }),
        runTests: async () => ({ pass: 10, fail: 0, exitCode: 0 }),
        prepareRoute: async () => ({ observedAt: new Date().toISOString(), quota: {} }),
        selectLanes: () => ({ workers: ['agy-neon'], reviewers: ['codex-sol'], reason: 'fake' }),
        runZeroshot: async () => ({ exitCode: 0, worktreePath: join(dir, 'wt-clean'), branch: 'zs/clean' }),
        runGoldenTests: async () => {
          goldenCalled = true;
          return makePassGoldenResult();
        },
      },
    );

    assert.equal(goldenCalled, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.report.verdict, 'candidate');
  });
});

test('candidate golden run times out via options.goldenTimeoutMs and records timeout rejection reason', async () => {
  await withTempDir(async (dir) => {
    const targetDir = join(dir, 'zeroshot-kit');
    const worktreePath = join(dir, 'wt-hang');
    await mkdir(join(worktreePath, 'bin'), { recursive: true });
    await writeFile(
      join(worktreePath, 'bin', 'zs-golden.mjs'),
      'setTimeout(() => {}, 60000);\n',
      'utf8',
    );
    const proposalPath = join(dir, 'proposal.json');
    await writeFile(proposalPath, JSON.stringify({ task: 'Hanging golden' }), 'utf8');

    const result = await runImprove(
      makeConfig(targetDir),
      { proposal: proposalPath, target: targetDir, goldenIds: ['num-clamp'], goldenRepeat: 1, goldenTimeoutMs: 250 },
      {
        runsRoot: join(dir, 'runs'),
        archivePath: join(dir, 'runs', 'archive.jsonl'),
        env: {},
        appendLedgerEvent: async () => ({ ok: true }),
        runGit: makeGitFake({ diffNameOnlyZ: 'lib/x.mjs\0' }),
        runTests: async () => ({ pass: 10, fail: 0, exitCode: 0 }),
        prepareRoute: async () => ({ observedAt: new Date().toISOString(), quota: {} }),
        selectLanes: () => ({ workers: ['agy-neon'], reviewers: ['codex-sol'], reason: 'fake' }),
        runZeroshot: async () => ({ exitCode: 0, worktreePath, branch: 'zs/hang' }),
      },
    );

    assert.equal(result.exitCode, 1);
    assert.equal(result.report.verdict, 'rejected');
    assert.equal(result.report.golden.verdict, 'error');
    assert.equal(result.report.golden.reason, 'Altın set zaman aşımına uğradı (250ms)');
    assert.ok(result.report.reasons.includes('Altın set aday kodla çalıştırılamadı: Altın set zaman aşımına uğradı (250ms)'));
  });
});
