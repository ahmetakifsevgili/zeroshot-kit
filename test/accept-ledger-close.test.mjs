import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runAcceptance } from '../lib/accept.mjs';
import { defaultConfig, readConfig } from '../lib/config.mjs';

const config = await readConfig(defaultConfig);
const fixturesDir = fileURLToPath(new URL('../fixtures/acceptance', import.meta.url));
const seedDir = join(fixturesDir, 'seed');

const sampleSelection = {
  blocked: false,
  worker: { id: 'codex-luna', family: 'openai' },
  acceptance: { id: 'agy-neon', family: 'google' },
  code: { id: 'agy-neon', family: 'google' },
  reason: 'Risk small.',
};

async function makeTempDir(t) {
  const root = await mkdtemp(join(tmpdir(), 'zs-accept-ledger-close-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

function makeDeps(scratch, overrides = {}) {
  const runsRoot = join(scratch, 'runs');
  const tempBaseDir = join(scratch, 'tmp');
  const worktreePath = join(scratch, 'wt-result');
  const ticks = [
    new Date('2026-12-16T07:00:00.000Z'),
    new Date('2026-12-16T07:00:05.250Z'),
  ];
  let tickIndex = 0;
  const clock = () => ticks[Math.min(tickIndex++, ticks.length - 1)];

  return {
    worktreePath,
    deps: {
      runsRoot,
      tempBaseDir,
      worktreesDir: join(scratch, 'state-worktrees'),
      env: {},
      clock,
      route: async () => ({ env: {}, redact: (s) => s, quota: {}, now: ticks[0], clock }),
      refresh: async () => {},
      select: () => sampleSelection,
      validate: async () => {},
      capture: async () => '',
      submit: async () => ({
        exitCode: 0,
        runId: 'accept-run-1',
        worktreePath,
        branch: 'zeroshot/accept-1',
        terminalResult: { status: 'succeeded', reason: 'accepted' },
      }),
      runVisibleTests: async () => ({ exitCode: 0, timedOut: false, ok: true, output: 'ok' }),
      hiddenCheck: async () => ({ ok: true, failures: [] }),
      ...overrides,
    },
  };
}

test('runAcceptance closes ledger with exactly one failed event when a late step after submit throws', async (t) => {
  const scratch = await makeTempDir(t);
  const ledgerEvents = [];
  const { worktreePath, deps } = makeDeps(scratch, {
    appendLedgerEvent: async (event) => {
      ledgerEvents.push(event);
      return { ok: true };
    },
    runVisibleTests: async () => {
      throw new Error('visible test runner crashed unexpectedly');
    },
  });
  await mkdir(worktreePath, { recursive: true });

  await assert.rejects(
    () => runAcceptance(config, { dryRun: false, keep: false }, deps),
    /visible test runner crashed unexpectedly/,
  );

  assert.deepEqual(
    ledgerEvents.map((e) => e.state),
    ['submitted', 'working', 'failed'],
  );
  const finalEvent = ledgerEvents[2];
  assert.equal(finalEvent.lane, 'codex-luna');
  assert.equal(finalEvent.duration_s, 5.25);
  assert.match(finalEvent.summary, /visible test runner crashed unexpectedly/);
});

test('runAcceptance normal successful run emits submitted, working, and exactly one completed event', async (t) => {
  const scratch = await makeTempDir(t);
  const ledgerEvents = [];
  const { worktreePath, deps } = makeDeps(scratch, {
    appendLedgerEvent: async (event) => {
      ledgerEvents.push(event);
      return { ok: true };
    },
  });
  await cp(seedDir, worktreePath, { recursive: true });

  const result = await runAcceptance(config, { dryRun: false, keep: false }, deps);
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.verdict, 'pass');
  assert.deepEqual(
    ledgerEvents.map((e) => e.state),
    ['submitted', 'working', 'completed'],
  );
});

test('runAcceptance already-handled hiddenCheck throw still emits exactly one final failed event without duplicates', async (t) => {
  const scratch = await makeTempDir(t);
  const ledgerEvents = [];
  const { worktreePath, deps } = makeDeps(scratch, {
    appendLedgerEvent: async (event) => {
      ledgerEvents.push(event);
      return { ok: true };
    },
    hiddenCheck: async () => {
      throw new Error('hidden checker boom');
    },
  });
  await cp(seedDir, worktreePath, { recursive: true });

  const result = await runAcceptance(config, { dryRun: false, keep: false }, deps);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.verdict, 'fail');
  assert.deepEqual(
    ledgerEvents.map((e) => e.state),
    ['submitted', 'working', 'failed'],
  );
});
