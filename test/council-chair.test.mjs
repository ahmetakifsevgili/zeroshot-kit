import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { main as runCouncilCli } from '../bin/zs-council.mjs';
import { resolveCouncilChair, runCouncil, selectCouncilMembers } from '../lib/council.mjs';
import { readEvents } from '../lib/ledger.mjs';

const MEMBERS = [
  { id: 'claude-sonnet', harness: 'claude', family: 'anthropic', provider: 'anthropic', model: 'claude-sonnet-5-5', quotaRow: 'claude', enabled: true, roles: ['reviewer'] },
  { id: 'codex-sol', harness: 'codex', family: 'openai', provider: 'openai', model: 'gpt-6.2-sol', quotaRow: 'codex', enabled: true, roles: ['worker', 'reviewer'] },
  { id: 'agy-neon', harness: 'antigravity', family: 'google', provider: 'google', model: 'gemini-4-neon-medium', quotaRow: 'antigravity', enabled: true, roles: ['worker', 'reviewer'] },
];

test('runCouncil returns chair_unavailable before round1 when chairExplicit is true and chair quotaRow is SKIP', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zs-council-chair-explicit-'));
  const ledgerFile = join(dir, 'events.jsonl');
  const runDir = join(dir, 'run');
  const prevLedger = process.env.TEAM_LEDGER;
  process.env.TEAM_LEDGER = ledgerFile;

  let calls = 0;
  const runMember = async () => {
    calls += 1;
    return 'should not be called';
  };

  try {
    const result = await runCouncil(
      {
        question: 'Açık başkan kotası testi',
        members: MEMBERS,
        chair: MEMBERS[0],
        cwd: dir,
        runDir,
        quotaRows: {
          claude: { status: 'SKIP' },
          codex: { status: 'OK' },
          antigravity: { status: 'OK' },
        },
        chairExplicit: true,
      },
      { runMember, now: () => new Date('2026-12-16T06:00:00Z') },
    );

    assert.equal(calls, 0);
    assert.equal(result.status, 'chair_unavailable');
    assert.equal(result.failedPhase, 'quota');
    assert.equal(result.synthesis, null);
    assert.deepEqual(result.chair, {
      id: 'claude-sonnet',
      family: 'anthropic',
      quotaRow: 'claude',
      status: 'SKIP',
    });

    const written = JSON.parse(await readFile(join(runDir, 'council.json'), 'utf8'));
    assert.equal(written.status, 'chair_unavailable');
    assert.equal(written.failedPhase, 'quota');

    const { events, invalid } = await readEvents(ledgerFile);
    assert.equal(invalid, 0);
    const parentEvents = events.filter((e) => e.task_id === result.parentTaskId);
    assert.equal(parentEvents.at(-1)?.state, 'rejected');
    assert.match(parentEvents.at(-1)?.summary ?? '', /SKIP/);
  } finally {
    if (prevLedger === undefined) delete process.env.TEAM_LEDGER;
    else process.env.TEAM_LEDGER = prevLedger;
    await rm(dir, { recursive: true, force: true });
  }
});

test('runCouncil falls back to an eligible round1Ok member when chairExplicit is false and chair quotaRow is SKIP', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zs-council-chair-fallback-'));
  const ledgerFile = join(dir, 'events.jsonl');
  const runDir = join(dir, 'run');
  const prevLedger = process.env.TEAM_LEDGER;
  process.env.TEAM_LEDGER = ledgerFile;

  const calls = [];
  const runMember = async ({ member, phase }) => {
    calls.push({ id: member.id, phase });
    if (phase === 'synthesis') return 'Karar: yedek başkan sentezi';
    return `${member.id} ${phase} görüşü`;
  };

  try {
    const result = await runCouncil(
      {
        question: 'Yedek başkan testi',
        members: MEMBERS,
        chair: MEMBERS[0],
        cwd: dir,
        runDir,
        quotaRows: {
          claude: { status: 'SKIP' },
          codex: { status: 'OK' },
          antigravity: { status: 'OK' },
        },
        chairExplicit: false,
      },
      { runMember, now: () => new Date('2026-12-16T06:05:00Z') },
    );

    assert.equal(result.status, 'completed');
    assert.equal(result.failedPhase, null);
    assert.equal(result.chair.fallbackFrom, 'claude-sonnet');
    assert.notEqual(result.chair.id, 'claude-sonnet');
    assert.ok(['codex-sol', 'agy-neon'].includes(result.chair.id));
    assert.match(result.chairFallbackReason ?? '', /SKIP/);

    const synCall = calls.find((c) => c.phase === 'synthesis');
    assert.ok(synCall);
    assert.equal(synCall.id, result.chair.id);
    assert.equal(calls.some((c) => c.id === 'claude-sonnet'), false);
  } finally {
    if (prevLedger === undefined) delete process.env.TEAM_LEDGER;
    else process.env.TEAM_LEDGER = prevLedger;
    await rm(dir, { recursive: true, force: true });
  }
});

test('runCouncil uses configured chair for synthesis when chair quotaRow is OK', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zs-council-chair-ok-'));
  const ledgerFile = join(dir, 'events.jsonl');
  const runDir = join(dir, 'run');
  const prevLedger = process.env.TEAM_LEDGER;
  process.env.TEAM_LEDGER = ledgerFile;

  const calls = [];
  const runMember = async ({ member, phase }) => {
    calls.push({ id: member.id, phase });
    if (phase === 'synthesis') return 'Karar: asıl başkan sentezi';
    return `${member.id} ${phase} görüşü`;
  };

  try {
    const result = await runCouncil(
      {
        question: 'Normal başkan testi',
        members: MEMBERS,
        chair: MEMBERS[0],
        cwd: dir,
        runDir,
        quotaRows: {
          claude: { status: 'OK' },
          codex: { status: 'OK' },
          antigravity: { status: 'OK' },
        },
        chairExplicit: false,
      },
      { runMember, now: () => new Date('2026-12-16T06:10:00Z') },
    );

    assert.equal(result.status, 'completed');
    assert.equal(result.chair.id, 'claude-sonnet');
    assert.equal(result.chair.ok, true);
    assert.equal(result.chair.fallbackFrom, undefined);
    assert.equal(result.chairFallbackReason, undefined);

    const synCall = calls.find((c) => c.phase === 'synthesis');
    assert.equal(synCall?.id, 'claude-sonnet');
  } finally {
    if (prevLedger === undefined) delete process.env.TEAM_LEDGER;
    else process.env.TEAM_LEDGER = prevLedger;
    await rm(dir, { recursive: true, force: true });
  }
});

test('resolveCouncilChair and selectCouncilMembers handle defaults, explicit chair, and unknown chair', async () => {
  const config = {
    councilChair: 'claude-sonnet',
    lanes: [
      ...MEMBERS,
      { id: 'disabled-chair', harness: 'claude', family: 'anthropic', model: 'm', enabled: false, roles: ['reviewer'] },
    ],
  };

  const selected = selectCouncilMembers(
    config.lanes,
    {
      claude: { status: 'OK', h5: 90, weekly: 90 },
      codex: { status: 'OK', h5: 90, weekly: 90 },
      antigravity: { status: 'OK', h5: 90, weekly: 90 },
    },
    'critical',
  );
  assert.deepEqual(selected.map((m) => m.family), ['anthropic', 'google', 'openai']);

  assert.equal(resolveCouncilChair(config, selected, undefined)?.id, 'claude-sonnet');
  assert.equal(resolveCouncilChair(config, selected, 'codex-sol')?.id, 'codex-sol');
  assert.equal(
    resolveCouncilChair({ councilChair: 'disabled-chair', lanes: config.lanes }, selected, undefined)?.id,
    selected[0].id,
  );
  assert.throws(
    () => resolveCouncilChair(config, selected, 'olmayan-lane'),
    /Bilinmeyen chair lane: olmayan-lane/,
  );

  // CLI passes chairExplicit: true when --chair is provided
  let received = null;
  const exitCode = await runCouncilCli(
    ['--explicit', '--chair', 'codex-sol', '--question', 'CLI chair testi', '--run-dir', join(tmpdir(), 'zs-council-cli-chair')],
    {
      readConfig: async () => ({
        quotaCmd: 'fake-quota',
        quotaTimeoutMs: 1000,
        quotaCacheSec: 0,
        councilChair: 'claude-sonnet',
        lanes: MEMBERS,
      }),
      readQuota: async () => ({
        claude: { status: 'OK' },
        codex: { status: 'OK' },
        antigravity: { status: 'OK' },
      }),
      runCouncil: async (opts) => {
        received = opts;
        return { status: 'completed', synthesis: 'ok' };
      },
    },
  );
  assert.equal(exitCode, 0);
  assert.equal(received?.chairExplicit, true);
  assert.equal(received?.chair?.id, 'codex-sol');
});
