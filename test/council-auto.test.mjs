import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { defaultConfig, readConfig, readJson } from '../lib/config.mjs';
import {
  autoConveneTrigger,
  conveneCouncil,
  defaultCouncilRunner,
  detectReviewDisagreement,
} from '../lib/council-auto.mjs';

function verifier(node, verdict, diagnostic = 'detay') {
  return {
    message: JSON.stringify({ diagnostic, signals: { verdict } }),
    execution: { node, execution: 1 },
  };
}

const LANES = [
  { id: 'claude-opus', enabled: true, family: 'anthropic', provider: 'anthropic', model: 'claude-opus', roles: ['reviewer'], quotaRow: 'claude' },
  { id: 'codex-sol', enabled: true, family: 'openai', provider: 'openai', model: 'gpt-5.4', roles: ['reviewer'], quotaRow: 'codex' },
  { id: 'agy-neon', enabled: true, family: 'google', provider: 'google', model: 'gemini-4-neon', roles: ['reviewer'], quotaRow: 'antigravity' },
];

const BASE_CONFIG = {
  councilAuto: true,
  councilChair: 'claude-opus',
  quotaCmd: 'fake-quota',
  quotaTimeoutMs: 5000,
  quotaCacheSec: 0,
  lanes: LANES,
};

test('detectReviewDisagreement identifies tests accepted + review rejected on failed runs', () => {
  const realCase = {
    status: 'failed',
    reason: 'change_attempts_exhausted',
    context: {
      verifiers: [
        verifier('tests', 'accepted', 'npm test passed'),
        verifier('acceptance', 'rejected', 'missing edge case'),
        verifier('code', 'rejected', 'style issue'),
      ],
    },
  };
  assert.equal(detectReviewDisagreement(realCase), true);

  // Only code rejected with tests accepted is also a disagreement
  assert.equal(detectReviewDisagreement({
    status: 'failed',
    context: {
      verifiers: [
        verifier('tests', 'accepted'),
        verifier('code', 'rejected'),
      ],
    },
  }), true);
});

test('detectReviewDisagreement returns false for non-disagreement or malformed cases', () => {
  // tests rejected + review rejected -> false
  assert.equal(detectReviewDisagreement({
    status: 'failed',
    context: {
      verifiers: [
        verifier('tests', 'rejected'),
        verifier('acceptance', 'rejected'),
        verifier('code', 'rejected'),
      ],
    },
  }), false);

  // all accepted -> false
  assert.equal(detectReviewDisagreement({
    status: 'failed',
    context: {
      verifiers: [
        verifier('tests', 'accepted'),
        verifier('acceptance', 'accepted'),
        verifier('code', 'accepted'),
      ],
    },
  }), false);

  // succeeded -> false
  assert.equal(detectReviewDisagreement({
    status: 'succeeded',
    context: {
      verifiers: [
        verifier('tests', 'accepted'),
        verifier('acceptance', 'rejected'),
      ],
    },
  }), false);

  // malformed message -> false (never throws)
  assert.equal(detectReviewDisagreement({
    status: 'failed',
    context: {
      verifiers: [
        { message: '{not-json', execution: { node: 'tests', execution: 1 } },
        { message: 'bad', execution: { node: 'acceptance', execution: 1 } },
      ],
    },
  }), false);

  assert.equal(detectReviewDisagreement(null), false);
  assert.equal(detectReviewDisagreement({ status: 'failed' }), false);
});

test('autoConveneTrigger respects guards and priority order', () => {
  const twoFailed = [
    { risk: 'small', workerLane: 'w1', runDir: '/r1', exitCode: 1 },
    { risk: 'normal', workerLane: 'w2', runDir: '/r2', exitCode: 1 },
  ];
  const singleFailed = [{ risk: 'normal', workerLane: 'w1', runDir: '/r1', exitCode: 1 }];
  const disagreementResult = {
    exitCode: 1,
    terminalResult: {
      status: 'failed',
      reason: 'change_attempts_exhausted',
      context: {
        verifiers: [
          verifier('tests', 'accepted'),
          verifier('acceptance', 'rejected'),
        ],
      },
    },
  };

  // Guards
  assert.equal(autoConveneTrigger({ config: { councilAuto: false }, options: {}, task: {}, attempts: twoFailed, result: { exitCode: 1 } }), null);
  assert.equal(autoConveneTrigger({ config: { councilAuto: true }, options: { dryRun: true }, task: {}, attempts: twoFailed, result: { exitCode: 1 } }), null);
  assert.equal(autoConveneTrigger({ config: { councilAuto: true }, options: { detach: true }, task: {}, attempts: twoFailed, result: { exitCode: 1 } }), null);
  assert.equal(autoConveneTrigger({ config: { councilAuto: true }, options: {}, task: {}, attempts: twoFailed, result: { exitCode: 1, blocked: true } }), null);
  assert.equal(autoConveneTrigger({ config: { councilAuto: true }, options: {}, task: {}, attempts: [], result: { exitCode: 1 } }), null);

  // Two failed attempts -> repeated_failures (even if disagreement also present)
  const rep = autoConveneTrigger({ config: { councilAuto: true }, options: {}, task: {}, attempts: twoFailed, result: disagreementResult });
  assert.equal(rep?.reason, 'repeated_failures');

  // Single failed attempt with disagreement -> review_disagreement
  const dis = autoConveneTrigger({ config: { councilAuto: true }, options: {}, task: {}, attempts: singleFailed, result: disagreementResult });
  assert.equal(dis?.reason, 'review_disagreement');

  // Critical + task.council -> critical_opt_in (exit 0 or 1)
  const critOk = autoConveneTrigger({
    config: { councilAuto: true },
    options: {},
    task: { council: true },
    attempts: [{ risk: 'critical', workerLane: 'w1', runDir: '/r1', exitCode: 0 }],
    result: { exitCode: 0 },
  });
  assert.equal(critOk?.reason, 'critical_opt_in');

  const critFail = autoConveneTrigger({
    config: { councilAuto: true },
    options: {},
    task: { council: true },
    attempts: [{ risk: 'critical', workerLane: 'w1', runDir: '/r1', exitCode: 1 }],
    result: { exitCode: 1 },
  });
  assert.equal(critFail?.reason, 'critical_opt_in');

  // Normal + task.council -> null
  assert.equal(autoConveneTrigger({
    config: { councilAuto: true },
    options: {},
    task: { council: true },
    attempts: [{ risk: 'normal', workerLane: 'w1', runDir: '/r1', exitCode: 0 }],
    result: { exitCode: 0 },
  }), null);
});

test('conveneCouncil fails closed when readQuota throws or returns empty', async () => {
  let councilCalled = false;
  const runCouncil = async () => {
    councilCalled = true;
    return { status: 'completed' };
  };

  const errRes = await conveneCouncil(
    {
      config: BASE_CONFIG,
      task: { title: 'Test', cwd: 'D:/repo' },
      trigger: { reason: 'repeated_failures', detail: '2 başarısız deneme' },
      attempts: [{ risk: 'small', exitCode: 1 }, { risk: 'normal', exitCode: 1 }],
      result: { exitCode: 1 },
      councilDir: 'D:/tmp/council',
    },
    {
      readQuota: async () => { throw new Error('quota down'); },
      runCouncil,
      runMember: async () => 'unused',
      log: () => {},
    },
  );
  assert.equal(errRes.status, 'skipped');
  assert.match(errRes.reason, /kota okunamadı/);
  assert.equal(councilCalled, false);

  const emptyRes = await conveneCouncil(
    {
      config: BASE_CONFIG,
      task: { title: 'Test', cwd: 'D:/repo' },
      trigger: { reason: 'repeated_failures', detail: '2 başarısız deneme' },
      attempts: [{ risk: 'small', exitCode: 1 }, { risk: 'normal', exitCode: 1 }],
      result: { exitCode: 1 },
      councilDir: 'D:/tmp/council',
    },
    {
      readQuota: async () => ({}),
      runCouncil,
      runMember: async () => 'unused',
      log: () => {},
    },
  );
  assert.equal(emptyRes.status, 'skipped');
  assert.match(emptyRes.reason, /kota okunamadı/);
  assert.equal(councilCalled, false);
});

test('conveneCouncil skips without calling runCouncil when fewer than 2 families have OK quota', async () => {
  let councilCalled = false;
  const res = await conveneCouncil(
    {
      config: BASE_CONFIG,
      task: { title: 'Test', cwd: 'D:/repo' },
      trigger: { reason: 'review_disagreement', detail: 'anlaşmazlık' },
      attempts: [{ risk: 'normal', exitCode: 1 }],
      result: { exitCode: 1 },
      councilDir: 'D:/tmp/council',
    },
    {
      readQuota: async () => ({
        claude: { status: 'OK', h5: 10, weekly: 20 },
        codex: { status: 'SKIP', h5: 90, weekly: 95 },
        antigravity: { status: 'UNKNOWN', h5: null, weekly: null },
      }),
      runCouncil: async () => {
        councilCalled = true;
        return { status: 'completed' };
      },
      runMember: async () => 'unused',
      log: () => {},
    },
  );
  assert.equal(res.status, 'skipped');
  assert.match(res.reason, /yeter sayı/);
  assert.equal(councilCalled, false);
});

test('conveneCouncil runs council once with explicit:false when quorum is OK and returns completed result', async () => {
  const councilCalls = [];
  const councilDir = join(tmpdir(), 'zs-council-auto-ok');
  const longReason = 'x'.repeat(5000);
  const res = await conveneCouncil(
    {
      config: BASE_CONFIG,
      task: { title: 'Kritik ödeme düzeltmesi', cwd: 'D:/repo' },
      trigger: { reason: 'repeated_failures', detail: '2 başarısız deneme' },
      attempts: [{ risk: 'small', exitCode: 1 }, { risk: 'normal', exitCode: 1 }],
      result: { exitCode: 1, terminalResult: { status: 'failed', reason: longReason } },
      councilDir,
    },
    {
      readQuota: async () => ({
        claude: { status: 'OK', h5: 10, weekly: 20 },
        codex: { status: 'OK', h5: 10, weekly: 20 },
        antigravity: { status: 'SKIP', h5: 90, weekly: 95 },
      }),
      runCouncil: async (opts) => {
        councilCalls.push(opts);
        return {
          status: 'completed',
          synthesis: 'Özet satırı\n- **Karar (Decision)**: Önce sözleşme testi eklenmeli.\n- **Gerekçe**: Netlik sağlar.',
        };
      },
      runMember: async () => 'unused',
      log: () => {},
    },
  );

  assert.equal(councilCalls.length, 1);
  assert.equal(councilCalls[0].explicit, false);
  assert.equal(councilCalls[0].chairExplicit, false);
  assert.match(councilCalls[0].question, /Kritik ödeme düzeltmesi/);
  assert.match(councilCalls[0].question, /repeated_failures/);
  assert.match(councilCalls[0].question, /2/);
  assert.equal(councilCalls[0].evidence.length, 2);
  assert.ok(councilCalls[0].evidence[1].content.length <= 4000);

  assert.equal(res.status, 'completed');
  assert.equal(res.trigger, 'repeated_failures');
  assert.equal(res.councilDir, councilDir);
  assert.equal(res.synthesisPath, join(councilDir, 'synthesis.md'));
  assert.match(res.decision, /Karar/);
  assert.ok(res.decision.length <= 300);
});

test('defaultCouncilRunner is a no-op under node --test', async () => {
  const res = await defaultCouncilRunner({ config: BASE_CONFIG, task: { title: 'T' }, trigger: { reason: 'repeated_failures' } });
  assert.deepEqual(res, { status: 'skipped', reason: 'test çalıştırıcısı' });
});

test('config councilAuto defaults to true and rejects non-boolean values', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'zs-council-auto-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'config.json');
  const config = await readJson(defaultConfig);
  delete config.councilAuto;
  await writeFile(path, JSON.stringify(config));
  assert.equal((await readConfig(path)).councilAuto, true);
  config.councilAuto = 'yes';
  await writeFile(path, JSON.stringify(config));
  await assert.rejects(readConfig(path), /Config councilAuto alanı boolean olmalı/);
});
