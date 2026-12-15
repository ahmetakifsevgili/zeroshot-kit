import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCouncil, shouldConvene } from '../lib/council.mjs';
import { main as runCouncilCli } from '../bin/zs-council.mjs';
import { buildMemberInvocation } from '../lib/council-runner.mjs';
import { readEvents } from '../lib/ledger.mjs';

const MEMBERS = [
  { id: 'claude-opus', family: 'anthropic', provider: 'anthropic', model: 'claude-opus-4-6', quotaRow: 'claude' },
  { id: 'codex-sol', family: 'openai', provider: 'openai', model: 'gpt-5.4', quotaRow: 'codex' },
  { id: 'agy-neon', family: 'google', provider: 'google', model: 'gemini-4-neon', quotaRow: 'antigravity' },
];

const OK_QUOTA = {
  claude: { status: 'OK' },
  codex: { status: 'OK' },
  antigravity: { status: 'OK' },
};

test('shouldConvene matrix', () => {
  assert.equal(shouldConvene({ risk: 'small', explicit: false, disagreement: false }), false);
  assert.equal(shouldConvene({ risk: 'normal', explicit: false, disagreement: false }), false);
  assert.equal(shouldConvene({ risk: 'critical', explicit: false, disagreement: false }), true);
  assert.equal(shouldConvene({ risk: 'normal', explicit: true, disagreement: false }), true);
  assert.equal(shouldConvene({ risk: 'small', explicit: false, disagreement: true }), true);
  assert.equal(shouldConvene({}), false);
});

test('runCouncil anonymizes round-2 prompts, preserves dissent in synthesis, writes files, and logs ledger events', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zs-council-test-'));
  const ledgerFile = join(dir, 'events.jsonl');
  const runDir = join(dir, 'run');
  const prevLedger = process.env.TEAM_LEDGER;
  process.env.TEAM_LEDGER = ledgerFile;

  const calls = [];
  const runMember = async ({ member, prompt, phase }) => {
    calls.push({ id: member.id, phase, prompt });
    if (phase === 'round1') {
      if (member.id === 'codex-sol') {
        return `Pozisyon: HAYIR. Ben ${member.id} (${member.model}, ${member.provider}) olarak reddediyorum.`;
      }
      return `Pozisyon: EVET. Ben ${member.id} (${member.model}, ${member.provider}) olarak onaylıyorum.`;
    }
    if (phase === 'round2') {
      return `Eleştiri tamamlandı. Güncellenmiş pozisyon: ${member.id === 'codex-sol' ? 'HAYIR' : 'EVET'}.`;
    }
    if (phase === 'synthesis') {
      return 'Karar: EVET\nMuhalefet serhi: codex-sol HAYIR oyu verdi.\nKill criteria: Hata oranı %5 aşarsa.';
    }
    throw new Error(`Unexpected phase: ${phase}`);
  };

  try {
    const result = await runCouncil(
      {
        question: 'Canlı ortama geçiş yapılsın mı?',
        evidence: [{ label: 'test-raporu', content: 'Tüm testler geçti.' }],
        members: MEMBERS,
        chair: MEMBERS[0],
        cwd: dir,
        runDir,
        quotaRows: OK_QUOTA,
      },
      { runMember, now: () => new Date('2026-12-14T05:00:00Z') },
    );

    assert.equal(result.status, 'completed');
    assert.equal(result.failedPhase, null);
    assert.equal(calls.length, 7); // 3 round1 + 3 round2 + 1 synthesis

    // Anonymization: round-2 prompts must not contain any lane, model, provider, or family names
    const r2Calls = calls.filter((c) => c.phase === 'round2');
    assert.equal(r2Calls.length, 3);
    for (const c of r2Calls) {
      assert.match(c.prompt, /Gorus A/);
      assert.match(c.prompt, /Gorus B/);
      for (const m of MEMBERS) {
        assert.equal(c.prompt.toLowerCase().includes(m.id.toLowerCase()), false, `round2 leaked ${m.id}`);
        assert.equal(c.prompt.toLowerCase().includes(m.model.toLowerCase()), false, `round2 leaked ${m.model}`);
        assert.equal(c.prompt.toLowerCase().includes(m.provider.toLowerCase()), false, `round2 leaked ${m.provider}`);
        assert.equal(c.prompt.toLowerCase().includes(m.family.toLowerCase()), false, `round2 leaked ${m.family}`);
      }
    }

    // Dissent preserved in synthesis input
    const synCall = calls.find((c) => c.phase === 'synthesis');
    assert.ok(synCall);
    assert.match(synCall.prompt, /Muhalefet serhi/);
    assert.match(synCall.prompt, /Pozisyon: HAYIR/);
    assert.match(synCall.prompt, /Pozisyon: EVET/);

    // Files written
    const qMd = await readFile(join(runDir, 'question.md'), 'utf8');
    assert.match(qMd, /Canlı ortama geçiş yapılsın mı\?/);
    const r1Codex = await readFile(join(runDir, 'round1', 'codex-sol.md'), 'utf8');
    assert.match(r1Codex, /Pozisyon: HAYIR/);
    const r2Agy = await readFile(join(runDir, 'round2', 'agy-neon.md'), 'utf8');
    assert.match(r2Agy, /Eleştiri tamamlandı/);
    const synMd = await readFile(join(runDir, 'synthesis.md'), 'utf8');
    assert.match(synMd, /Muhalefet serhi/);
    const councilJson = JSON.parse(await readFile(join(runDir, 'council.json'), 'utf8'));
    assert.equal(councilJson.status, 'completed');
    assert.equal(councilJson.members.length, 3);

    // Ledger parent/child events
    const { events } = await readEvents(ledgerFile);
    const parentEvents = events.filter((e) => e.task_id === result.parentTaskId);
    assert.equal(parentEvents.at(-1).state, 'completed');
    assert.equal(parentEvents[0].source, 'council');
    const childEvents = events.filter((e) => e.parent_id === result.parentTaskId);
    assert.ok(childEvents.length >= 7);
  } finally {
    if (prevLedger === undefined) delete process.env.TEAM_LEDGER;
    else process.env.TEAM_LEDGER = prevLedger;
    await rm(dir, { recursive: true, force: true });
  }
});

test('quorum rules: skips non-OK quota rows and returns insufficient_quorum without calling chair', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zs-council-quorum-'));
  const runDir = join(dir, 'run');
  let called = 0;
  const runMember = async () => {
    called += 1;
    return 'ok';
  };

  try {
    const result = await runCouncil(
      {
        question: 'Quorum testi',
        members: MEMBERS,
        chair: MEMBERS[0],
        cwd: dir,
        runDir,
        quotaRows: {
          claude: { status: 'OK' },
          codex: { status: 'SKIP' },
          antigravity: { status: 'UNKNOWN' },
        },
      },
      { runMember },
    );

    assert.equal(result.status, 'insufficient_quorum');
    assert.equal(called, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('member failure tolerance: continues if >= 2 families remain after round1 failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zs-council-fail-'));
  const runDir = join(dir, 'run');
  const runMember = async ({ member, phase }) => {
    if (member.id === 'agy-neon' && phase === 'round1') {
      throw new Error('timeout');
    }
    if (phase === 'synthesis') return 'Karar: devam';
    return `${member.id} ${phase} yanıtı`;
  };

  try {
    const result = await runCouncil(
      {
        question: 'Hata toleransı testi',
        members: MEMBERS,
        chair: MEMBERS[0],
        cwd: dir,
        runDir,
        quotaRows: OK_QUOTA,
      },
      { runMember },
    );

    assert.equal(result.status, 'completed');
    assert.equal(result.rounds.round1.filter((r) => !r.ok).length, 1);
    assert.equal(result.rounds.round2.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('buildMemberInvocation builds expected args for anthropic, openai, and google', () => {
  const claudeSpec = buildMemberInvocation({ member: MEMBERS[0], cwd: 'D:\\repo' });
  assert.equal(claudeSpec.program, 'claude');
  assert.deepEqual(claudeSpec.args, ['-p', '--model', 'claude-opus-4-6', '--permission-mode', 'plan']);

  const codexSpec = buildMemberInvocation({ member: MEMBERS[1], cwd: 'D:\\repo', runDir: 'D:\\run', taskId: 'T-1' });
  assert.equal(codexSpec.program, 'pwsh');
  assert.ok(codexSpec.args.includes('codex'));
  assert.ok(codexSpec.args.includes('read'));

  const agySpec = buildMemberInvocation({ member: MEMBERS[2], cwd: 'D:\\repo', runDir: 'D:\\run', taskId: 'T-2' });
  assert.equal(agySpec.program, 'pwsh');
  assert.ok(agySpec.args.includes('agy'));
  assert.ok(agySpec.args.includes('read'));
});

test('runCouncil returns quota_unknown when quotaRows is missing and explicit is false', async () => {
  const res = await runCouncil(
    {
      question: 'Test question',
      members: [
        { id: 'agy-neon', family: 'google', model: 'm1', provider: 'antigravity', quotaRow: 'antigravity' },
        { id: 'codex-sol', family: 'openai', model: 'm2', provider: 'codex', quotaRow: 'codex' },
      ],
      quotaRows: undefined,
      explicit: false,
    },
    { runMember: async () => ({ ok: true, text: 'ok' }) },
  );
  assert.equal(res.status, 'quota_unknown');
  assert.equal(res.failedPhase, 'quota');
});

test('runCouncil returns insufficient_quorum when round2 drops below 2 families and does not call chair', async () => {
  let chairCalled = false;
  const members = [
    { id: 'agy-neon', family: 'google', model: 'm1', provider: 'antigravity', quotaRow: 'antigravity' },
    { id: 'codex-sol', family: 'openai', model: 'm2', provider: 'codex', quotaRow: 'codex' },
  ];
  const res = await runCouncil(
    {
      question: 'Should agy-neon or codex-sol lead?',
      evidence: ['agy-neon log'],
      members,
      chair: members[0],
      quotaRows: { antigravity: { status: 'OK' }, codex: { status: 'OK' } },
    },
    {
      runMember: (() => {
        let calls = 0;
        return async (member, prompt) => {
          calls += 1;
          if (calls > 4) {
            chairCalled = true;
            return { ok: true, text: 'chair' };
          }
          if (calls > 2) {
            // Verify question and evidence are anonymized in round-2 prompt
            const text = String(prompt ?? '');
            assert.ok(!text.includes('agy-neon'));
            assert.ok(!text.includes('codex-sol'));
            const m = member?.member ?? member;
            if (m?.id === 'codex-sol') throw new Error('timeout');
          }
          return { ok: true, text: `answer from ${member.id}` };
        };
      })(),
    },
  );
  assert.equal(res.status, 'insufficient_quorum');
  assert.equal(res.failedPhase, 'round2');
  assert.equal(chairCalled, false);
});

test('runCouncil closes parent ledger task as failed with invalid === 0 on quota_unknown and round2 insufficient_quorum', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zs-council-ledger-fail-'));
  const ledgerFile = join(dir, 'events.jsonl');
  const prevLedger = process.env.TEAM_LEDGER;
  process.env.TEAM_LEDGER = ledgerFile;

  const members = [
    { id: 'agy-neon', family: 'google', model: 'm1', provider: 'antigravity', quotaRow: 'antigravity' },
    { id: 'codex-sol', family: 'openai', model: 'm2', provider: 'codex', quotaRow: 'codex' },
  ];

  try {
    const quotaRes = await runCouncil(
      {
        question: 'Ledger quota_unknown test',
        members,
        cwd: dir,
        quotaRows: undefined,
        explicit: false,
      },
      { runMember: async () => 'ok' },
    );
    assert.equal(quotaRes.status, 'quota_unknown');

    let calls = 0;
    const round2Res = await runCouncil(
      {
        question: 'Ledger round2 quorum test',
        members,
        chair: members[0],
        cwd: dir,
        quotaRows: { antigravity: { status: 'OK' }, codex: { status: 'OK' } },
      },
      {
        runMember: async ({ member }) => {
          calls += 1;
          if (calls > 2 && member.id === 'codex-sol') throw new Error('timeout');
          return `answer from ${member.id}`;
        },
      },
    );
    assert.equal(round2Res.status, 'insufficient_quorum');
    assert.equal(round2Res.failedPhase, 'round2');

    const { events, invalid } = await readEvents(ledgerFile);
    assert.equal(invalid, 0);
    const quotaParent = events.filter((e) => e.task_id === quotaRes.parentTaskId);
    assert.equal(quotaParent.at(-1)?.state, 'failed');
    const round2Parent = events.filter((e) => e.task_id === round2Res.parentTaskId);
    assert.equal(round2Parent.at(-1)?.state, 'failed');
  } finally {
    if (prevLedger === undefined) delete process.env.TEAM_LEDGER;
    else process.env.TEAM_LEDGER = prevLedger;
    await rm(dir, { recursive: true, force: true });
  }
});

test('zs-council CLI passes --explicit to runCouncil as explicit: true', async () => {
  let received = null;
  const exitCode = await runCouncilCli(
    ['--explicit', '--question', 'Explicit testi?', '--run-dir', join(tmpdir(), 'zs-council-cli-explicit')],
    {
      readConfig: async () => ({
        quotaCmd: 'fake-quota',
        quotaTimeoutMs: 1000,
        quotaCacheSec: 0,
        councilChair: 'claude-opus',
        lanes: MEMBERS.map((m) => ({ ...m, enabled: true, roles: ['reviewer'] })),
      }),
      readQuota: async () => { throw new Error('quota unavailable'); },
      runCouncil: async (opts) => {
        received = opts;
        return { status: 'completed', synthesis: 'ok' };
      },
    },
  );
  assert.equal(exitCode, 0);
  assert.equal(received?.explicit, true);
});
