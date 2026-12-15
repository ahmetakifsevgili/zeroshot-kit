import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { defaultConfig, readConfig } from '../lib/config.mjs';
import { laneStats, readHistory } from '../lib/history.mjs';
import { estimateRunCost } from '../lib/pricing.mjs';
import { fiveHourResetTime, parseQuota, sampleQuota } from '../lib/quota.mjs';
import { chooseLanes, classifyRisk } from '../lib/route.mjs';

const config = await readConfig(defaultConfig);
const now = new Date(2026, 11, 13, 20);
const quota = parseQuota([
  'codex: 5h=12% | weekly=40% | reset=22:00 | status=OK | wreset=2026-12-19 20:00',
  'antigravity: 5h=20% | weekly=30% | reset=23:00 | status=OK | wreset=2026-12-18 20:00',
  'antigravity-claude: 5h=35% | weekly=65% | reset=23:00 | status=OK | wreset=2026-12-19 20:00',
  'claude: 5h=5% | weekly=10% | reset=22:00 | status=OK | wreset=2026-12-14 20:00',
].join('\n'));
const choose = (overrides = {}) => chooseLanes({ lanes: config.lanes, quota, now, ...overrides });
const lane = (id) => config.lanes.find((lane) => lane.id === id);

test('risk classification promotes target count and sensitive paths', () => {
  assert.equal(classifyRisk({}), 'normal');
  assert.equal(classifyRisk({ risk: 'small', targets: ['src/file.js'] }), 'small');
  assert.equal(classifyRisk({ risk: 'small', targets: ['a', 'b', 'c', 'd'] }), 'critical');
  assert.equal(classifyRisk({ targets: ['src/Billing/store.js'] }), 'critical');
  assert.throws(() => classifyRisk({ risk: 'low' }), /risk/);
  assert.throws(() => classifyRisk({ targets: 'src/main.js' }), /targets/);
});

test('critical selects the highest independent tier and applies strong headroom', () => {
  assert.equal(choose().worker.id, 'agy-neon');
  assert.equal(choose({ risk: 'critical' }).worker.id, 'agy-claude-opus');
  assert.equal(choose({ risk: 'critical' }).acceptance.id, 'agy-neon');
  const reviewOnly = { ...lane('agy-claude-opus'), roles: ['reviewer'], priority: 50 };
  assert.equal(choose({ lanes: [...config.lanes.slice(0, 3), reviewOnly], risk: 'critical' }).acceptance.id, reviewOnly.id);

  const atLimit = { ...quota, 'antigravity-claude': { ...quota['antigravity-claude'], h5: 50, weekly: 70 } };
  assert.equal(choose({ risk: 'critical', quota: atLimit }).worker.id, 'agy-claude-opus');
  atLimit['antigravity-claude'].h5 = 50.1;
  const reserved = choose({ risk: 'critical', quota: atLimit });
  assert.match(reserved.reason, /strong-reserve/);
  assert.equal(reserved.worker.id, 'agy-neon');
});

test('Claude lanes share a family across harnesses and CLI Claude remains the fallback', () => {
  const lanes = config.lanes.filter(({ id }) => id.startsWith('agy-claude-') || id === 'claude-sonnet');
  const blocked = choose({ lanes, risk: 'critical' });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.next, undefined);
  assert.match(blocked.reason, /claude-sonnet .*aynı aile|claude-sonnet: yazarla aynı aile/);
  assert.equal(choose({ lanes: [lane('agy-neon'), ...lanes] }).acceptance.id, 'agy-claude-sonnet');
  assert.equal(choose({ lanes: [lane('agy-neon'), lane('claude-sonnet')] }).acceptance.id, 'claude-sonnet');
});

test('blocked next is the earliest time a different-family pair can run', () => {
  const lanes = [lane('codex-sol'), lane('agy-neon')];
  const codex = { ...quota.codex, h5: 80, weekly: 95, status: 'SKIP' };
  const neon = { ...quota.antigravity, h5: 80, status: 'SKIP' };
  const blocked = choose({ lanes, quota: { codex, antigravity: neon } });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.next, new Date(2026, 11, 19, 20).toISOString());
  assert.equal(choose({ lanes, quota: { codex: { ...quota.codex, status: 'SKIP' }, antigravity: neon } }).next, undefined);
});

test('stale and future measurements cannot select a subscription lane', () => {
  const timestamp = (offset) => new Date(+now + offset).toISOString();
  for (const field of ['collectedAt', 'observedAt']) {
    for (const offset of [-120_001, 1]) {
      const result = choose({ collectedAt: timestamp(-30_000), [field]: timestamp(offset) });
      assert.equal(result.blocked, true);
      assert.match(result.reason, /stale-quota/);
      assert.equal(result.next, undefined);
    }
  }
  assert.equal(choose({ collectedAt: timestamp(-120_000), observedAt: timestamp(-120_000) }).blocked, false);
  assert.match(choose({ observedAt: timestamp(1) }).reason, /stale-quota/);
});

test('quota deltas are percentage points and individual reset boundaries invalidate samples', () => {
  const before = { quota, collectedAt: now.toISOString() };
  const after = {
    quota: { codex: { ...quota.codex, h5: 13.25, weekly: 40.5 } },
    observedAt: new Date(+now + 30_000).toISOString(),
    collectedAt: new Date(+now + 45_000).toISOString(),
  };
  assert.deepEqual(sampleQuota(before, after, 'codex'), { five: 1.25, week: 0.5 });
  after.quota.codex.reset = '23:00';
  assert.deepEqual(sampleQuota(before, after, 'codex'), { five: null, week: 0.5 });
  after.quota.codex.wreset = '2026-12-20 20:00';
  assert.deepEqual(sampleQuota(before, after, 'codex'), { five: null, week: null });
});

function record(id, succeeded, { risk = 'normal', role = 'worker', five = 1, week = 1, firstPass = succeeded } = {}) {
  return {
    risk, firstPass,
    terminalResult: succeeded === false ? { status: 'failed', reason: 'worker_failed' } : { status: 'succeeded' },
    ...(succeeded === false ? (role === 'worker' ? { workerRan: true } : { reviewerVerdict: true }) : {}),
    selection: { [role === 'worker' ? 'worker' : 'acceptance']: { id } },
    quotaDelta: { scope: 'shared-provider-window', [role]: { five, week } },
  };
}

test('learning filters by role and risk, retains only 40 recent runs and applies low acceptance and reserves', () => {
  const outcomes = Array.from({ length: 5 }, (_, index) =>
    record('codex-sol', index < 2, { risk: 'critical', role: 'reviewer' }));
  assert.equal(laneStats([record('codex-sol', true), ...outcomes], lane('codex-sol'), 'reviewer', 'critical').success, 0.4);
  const rejected = choose({ risk: 'critical', history: outcomes });
  assert.match(rejected.reason, /codex-sol \(reviewer, codex\): low-acceptance/);
  assert.equal(rejected.acceptance.id, 'agy-neon');

  const samples = [50, 51, 52].map((five) => record('codex-sol', true, { five }));
  const result = choose({ history: samples });
  assert.match(result.reason, /codex-sol \(worker, codex\): reserve/);
  assert.equal(result.acceptance.id, 'codex-sol');

  const forty = Array.from({ length: 40 }, () => record('codex-sol', true));
  const older = record('codex-sol', false);
  assert.equal(laneStats([older, ...forty], lane('codex-sol'), 'worker', 'normal').success, 1);
  const noFirstPass = laneStats([{ ...record('codex-sol', true), firstPass: undefined }], lane('codex-sol'), 'worker', 'normal');
  assert.equal(noFirstPass.n, 1);
  assert.equal(noFirstPass.success, 1);
  assert.equal(noFirstPass.firstPassRate, 0);
});

test('succeeded runs count as success regardless of firstPass while firstPassRate is reported without affecting routing', () => {
  const empty = laneStats([], lane('codex-sol'), 'worker', 'normal');
  assert.equal(empty.n, 0);
  assert.equal(empty.success, null);
  assert.equal(empty.firstPassRate, null);

  const multiTurnSuccess = record('codex-sol', true, { firstPass: false });
  const singleStat = laneStats([multiTurnSuccess], lane('codex-sol'), 'worker', 'normal');
  assert.equal(singleStat.n, 1);
  assert.equal(singleStat.success, 1);
  assert.equal(singleStat.firstPassRate, 0);

  const mixed = [
    record('codex-sol', true, { firstPass: true }),
    record('codex-sol', true, { firstPass: true }),
    record('codex-sol', true, { firstPass: false }),
    record('codex-sol', true, { firstPass: false }),
    record('codex-sol', false),
  ];
  const mixedStat = laneStats(mixed, lane('codex-sol'), 'worker', 'normal');
  assert.equal(mixedStat.n, 5);
  assert.equal(mixedStat.success, 0.8);
  assert.equal(mixedStat.firstPassRate, 0.4);

  const allSecondPass = Array.from({ length: 5 }, () => record('codex-sol', true, { firstPass: false }));
  const secondPassStat = laneStats(allSecondPass, lane('codex-sol'), 'worker', 'normal');
  assert.equal(secondPassStat.n, 5);
  assert.equal(secondPassStat.success, 1);
  assert.equal(secondPassStat.firstPassRate, 0);
  const selected = choose({ lanes: [lane('codex-sol'), lane('agy-neon')], history: allSecondPass });
  assert.equal(selected.blocked, false);
  assert.doesNotMatch(selected.reason, /codex-sol \(worker, codex\): low-acceptance/);
});

test('calibrated quality and metered quota cost take precedence over quota pressure', () => {
  const lanes = [lane('codex-sol'), lane('agy-neon')];
  const samples = (id, five, failures = 0) => Array.from({ length: 5 }, (_, index) =>
    record(id, index >= failures, { five, week: five }));
  const cheaper = [...samples('codex-sol', 1), ...samples('agy-neon', 5)];
  assert.equal(choose({ lanes, history: cheaper }).worker.id, 'codex-sol');
  const better = [...samples('codex-sol', 1, 1), ...samples('agy-neon', 5)];
  assert.equal(choose({ lanes, history: better }).worker.id, 'agy-neon');
  assert.equal(choose({ lanes: [{ ...lanes[0], priority: -1 }, lanes[1]], history: better }).worker.id, 'codex-sol');
});

test('ready PAYG and full worker lanes do not disable subscription cost ranking', () => {
  const payg = { ...lane('or-deepseek-flash'), enabled: true };
  const full = lane('agy-claude-sonnet');
  const lanes = [lane('codex-sol'), lane('agy-neon'), full, payg];
  const history = Array.from({ length: 5 }, () => [
    record('codex-sol', true), record('agy-neon', true, { five: 5, week: 5 }),
  ]).flat();
  const options = { lanes, history, readyPayg: new Set([payg.id]), fullWorkerLanes: new Set([full.id]) };
  assert.equal(choose(options).worker.id, 'codex-sol');
  assert.equal(choose({ ...options, workerPolicy: 'payg-first' }).worker.id, payg.id);
});

test('reviewer quality uses eligible independent reviewers in each billing group', () => {
  const writer = { ...lane('agy-claude-opus'), roles: ['worker'] };
  const reviewOnly = (id) => ({ ...lane(id), roles: ['reviewer'] });
  const sameFamily = reviewOnly('agy-claude-sonnet');
  const payg = { ...reviewOnly('or-deepseek-flash'), enabled: true, priority: 10 };
  const lanes = [writer, reviewOnly('agy-neon'), reviewOnly('codex-sol'), sameFamily, payg];
  const history = Array.from({ length: 5 }, (_, index) => [
    record('agy-neon', index !== 0, { role: 'reviewer', five: 0.5, week: 0.5 }),
    record('codex-sol', true, { role: 'reviewer' }),
  ]).flat();
  const options = { lanes, history, readyPayg: new Set([payg.id]) };
  assert.equal(choose(options).acceptance.id, 'codex-sol');
  assert.equal(choose({ ...options, reviewerPolicy: 'allow-payg' }).acceptance.id, 'codex-sol');
});

test('reserve and observed cost use remaining quota at the effective limits', () => {
  const neon = lane('agy-neon');
  const codex = { ...lane('codex-sol'), thresholds: { h5: 40 } };
  const lanes = [codex, neon];
  const history = Array.from({ length: 5 }, () => [
    record(codex.id, true, { five: 2, week: 0 }), record(neon.id, true, { five: 3, week: 0 }),
  ]).flat();
  assert.equal(choose({ lanes, history }).worker.id, neon.id);
  assert.equal(choose({ lanes: [lane('codex-sol'), neon], history }).worker.id, codex.id);

  const at = (h5) => ({ ...quota, codex: { ...quota.codex, h5 } });
  assert.match(choose({ lanes, history, quota: at(38) }).reason, /codex-sol \(worker, codex\): reserve/);
  assert.match(choose({ lanes, history, quota: at(40) }).reason, /codex-sol \(worker, codex\): quota-limit/);
  const expanded = { ...codex, thresholds: { h5: 90 } };
  const highUse = choose({ lanes: [expanded, { ...neon, roles: ['reviewer'] }], history, quota: at(82) });
  assert.equal(highUse.worker.id, codex.id);
});

test('blocked next omits a reset when measured reserve exceeds the effective weekly limit', () => {
  const codex = { ...lane('codex-sol'), roles: ['worker'], thresholds: { weekly: 50 } };
  const neon = { ...lane('agy-neon'), roles: ['reviewer'] };
  const lanes = [codex, neon];
  const withWeeklyUsage = (week) => Array.from({ length: 3 }, () => record(codex.id, true, { week }));
  const recoverable = choose({ lanes, history: withWeeklyUsage(20) });
  assert.match(recoverable.reason, /codex-sol \(worker, codex\): reserve/);
  assert.equal(recoverable.next, new Date(2026, 11, 19, 20).toISOString());
  const tooLarge = choose({ lanes, history: withWeeklyUsage(35) });
  assert.equal(tooLarge.blocked, true);
  assert.equal(tooLarge.next, undefined);
});

test('quota load is normalized against each lane’s effective limits', () => {
  const codex = { ...lane('codex-sol'), thresholds: { h5: 40 } };
  const neon = lane('agy-neon');
  const snapshot = { ...quota, codex: { ...quota.codex, h5: 35, weekly: 10 },
    antigravity: { ...quota.antigravity, h5: 10, weekly: 75 } };
  assert.equal(choose({ lanes: [codex, neon], quota: snapshot }).worker.id, neon.id);
  assert.equal(choose({ lanes: [lane('codex-sol'), neon], quota: snapshot }).worker.id, codex.id);
});

test('nearby acceptance rates in the same quality bucket are ranked by observed cost', () => {
  const lanes = [lane('codex-sol'), lane('agy-neon')];
  const history = [
    ...Array.from({ length: 10 }, (_, index) => record('codex-sol', index < 8)),
    ...Array.from({ length: 11 }, (_, index) => record('agy-neon', index < 9, { five: 5, week: 5 })),
  ];
  assert.equal(choose({ lanes, history }).worker.id, 'codex-sol');
});

async function tempRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'zs-kit-routing-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('history reads terminal decision records in measurement order', async (t) => {
  const root = await tempRoot(t);
  const write = async (name, contents) => {
    await mkdir(join(root, name));
    await writeFile(join(root, name, 'decision.json'), JSON.stringify(contents));
  };
  await write('20261213-200000', { ...record('codex-sol', true), collectedAt: now.toISOString() });
  await write('20261213-200000-2', { ...record('codex-sol', false), collectedAt: new Date(+now - 1_000).toISOString() });
  await write('20261213-200001', { collectedAt: now.toISOString() });
  assert.deepEqual((await readHistory(root)).map(({ firstPass }) => firstPass), [false, true]);
});

test('OpenRouter estimates use keyless prices, cache for 24h and degrade gracefully on fetch failure', async (t) => {
  const root = await tempRoot(t);
  const payg = lane('or-deepseek-flash');
  const reviewer = lane('codex-sol');
  const selection = { worker: payg, acceptance: reviewer, code: reviewer };
  const usage = { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 30, complete: true };
  let calls = 0;
  const fetchPrices = async (url, options) => {
    calls++;
    assert.equal(url, 'https://openrouter.ai/api/v1/models');
    assert.equal(options.headers, undefined);
    return { ok: true, json: async () => ({ data: [{ id: payg.model, pricing: {
      prompt: '0.001', completion: '0.002', input_cache_read: '0.0001',
    } }] }) };
  };
  const first = await estimateRunCost(selection, usage, root, { now, fetchPrices });
  assert.ok(Math.abs(first.estimatedCostUsd - 0.123) < 1e-12);
  assert.equal(first.pricingCollectedAt, now.toISOString());
  assert.equal(first.costEstimateScope, 'run-tokens-at-payg-rates');
  const outage = async () => { calls++; throw new Error('fixture outage'); };
  assert.deepEqual(await estimateRunCost(selection, usage, root, { now: new Date(+now + 86_399_999), fetchPrices: outage }), first);
  assert.deepEqual(await estimateRunCost(selection, usage, root, { now: new Date(+now + 86_400_000), fetchPrices: outage }), {
    estimatedCostUsd: null, pricingCollectedAt: null, costEstimateReason: 'pricing-unavailable',
  });
  assert.deepEqual(await estimateRunCost({ worker: reviewer, acceptance: reviewer, code: reviewer }, usage, root), {});
  assert.equal(calls, 2);
});

test('default config merges cheap lanes with 1-3 tiers and rejects out-of-range tiers', async (t) => {
  assert.deepEqual(
    ['codex-luna', 'agy-hydrogen', 'claude-haiku'].map((id) => lane(id)?.tier),
    [1, 1, 1],
  );
  assert.deepEqual(
    ['agy-neon', 'codex-sol', 'agy-claude-sonnet', 'claude-sonnet'].map((id) => lane(id)?.tier),
    [2, 2, 2, 2],
  );
  assert.equal(lane('agy-claude-opus')?.tier, 3);
  assert.equal(lane('agy-claude-opus')?.strong, true);

  const root = await tempRoot(t);
  const badPath = join(root, 'bad.config.json');
  const raw = { ...config, lanes: [{ ...lane('agy-neon'), tier: 4 }] };
  await writeFile(badPath, JSON.stringify(raw));
  await assert.rejects(() => readConfig(badPath), /lanes/);
});

test('risk targets tier 1/2/3 with closest-above then closest-below fallback for worker and reviewer', () => {
  const noResetQuota = {
    ...quota,
    claude: { ...quota.claude, wreset: '2026-12-19 20:00' },
  };
  const small = choose({ risk: 'small', quota: noResetQuota });
  assert.equal(small.worker.tier, 1);
  assert.equal(small.acceptance.tier, 1);
  assert.notEqual(small.worker.family, small.acceptance.family);

  const noTier1 = config.lanes.filter((item) => item.tier !== 1);
  const smallFallbackToMid = choose({ lanes: noTier1, risk: 'small', quota: noResetQuota });
  assert.equal(smallFallbackToMid.worker.tier, 2);
  assert.equal(smallFallbackToMid.acceptance.tier, 2);

  const onlyTier3Worker = [
    lane('agy-claude-opus'),
    { ...lane('agy-neon'), roles: ['reviewer'] },
  ];
  const smallFallbackToStrong = choose({ lanes: onlyTier3Worker, risk: 'small', quota: noResetQuota });
  assert.equal(smallFallbackToStrong.worker.id, 'agy-claude-opus');

  const noTier2 = config.lanes.filter((item) => item.tier !== 2);
  const normalFallback = choose({ lanes: noTier2, risk: 'normal', quota: noResetQuota });
  assert.equal(normalFallback.worker.id, 'agy-claude-opus');
  assert.equal(normalFallback.acceptance.tier, 1);

  const criticalFallback = choose({ lanes: noTier1.filter((item) => item.tier !== 3), risk: 'critical', quota: noResetQuota });
  assert.equal(criticalFallback.worker.tier, 2);
  assert.equal(criticalFallback.acceptance.tier, 2);
});

test('resetPriority candidates are ordered by earliest weekly reset time', () => {
  const lanes = [lane('agy-neon'), lane('codex-sol')];
  const codexEarlier = {
    ...quota,
    codex: { ...quota.codex, h5: 50, weekly: 85, wreset: '2026-12-14 02:00' },
    antigravity: { ...quota.antigravity, h5: 10, weekly: 20, wreset: '2026-12-14 14:00' },
  };
  assert.equal(choose({ lanes, quota: codexEarlier }).worker.id, 'codex-sol');

  const agyEarlier = {
    ...quota,
    codex: { ...quota.codex, h5: 10, weekly: 20, wreset: '2026-12-14 14:00' },
    antigravity: { ...quota.antigravity, h5: 50, weekly: 85, wreset: '2026-12-14 02:00' },
  };
  assert.equal(choose({ lanes, quota: agyEarlier }).worker.id, 'agy-neon');
});

test('fiveHourResetTime treats same-minute reset as now without shifting to next day', () => {
  const sameMinMid = new Date(2026, 11, 13, 14, 30, 25);
  const sameMinStart = new Date(2026, 11, 13, 14, 30, 0);
  const nextMin = new Date(2026, 11, 13, 14, 31, 0);
  assert.equal(fiveHourResetTime('14:30', sameMinMid), sameMinStart.getTime());
  assert.equal(fiveHourResetTime('14:30', sameMinStart), sameMinStart.getTime());
  assert.equal(fiveHourResetTime('14:30', nextMin), new Date(2026, 11, 14, 14, 30, 0).getTime());

  const lanes = [lane('codex-sol'), lane('agy-neon')];
  const blocked = choose({
    lanes,
    now: sameMinMid,
    quota: {
      codex: { ...quota.codex, h5: 80, reset: '14:30', status: 'SKIP' },
      antigravity: { ...quota.antigravity, h5: 80, reset: '14:30', status: 'SKIP' },
    },
  });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.next, undefined);
});

test('history counts only runs where the role executed and grants a retry 24h after low-acceptance', async (t) => {
  const infraFailure = {
    risk: 'normal',
    terminalResult: { status: 'failed', reason: 'startup_error' },
    selection: { worker: { id: 'codex-sol' }, acceptance: { id: 'agy-neon' } },
    collectedAt: new Date(+now - 1_000).toISOString(),
  };
  assert.equal(laneStats([infraFailure], lane('codex-sol'), 'worker', 'normal').n, 0);
  assert.equal(laneStats([infraFailure], lane('agy-neon'), 'reviewer', 'normal').n, 0);

  const workerFailed = {
    risk: 'normal',
    terminalResult: { status: 'failed', reason: 'worker_failed' },
    selection: { worker: { id: 'codex-sol' }, acceptance: { id: 'agy-neon' } },
    collectedAt: new Date(+now - 1_000).toISOString(),
  };
  assert.equal(laneStats([workerFailed], lane('codex-sol'), 'worker', 'normal').n, 1);
  assert.equal(laneStats([workerFailed], lane('codex-sol'), 'worker', 'normal').success, 0);
  assert.equal(laneStats([workerFailed], lane('agy-neon'), 'reviewer', 'normal').n, 0);

  const reviewerFailed = {
    ...workerFailed,
    reviewerVerdict: true,
  };
  assert.equal(laneStats([reviewerFailed], lane('agy-neon'), 'reviewer', 'normal').n, 1);
  assert.equal(laneStats([reviewerFailed], lane('agy-neon'), 'reviewer', 'normal').success, 0);

  const root = await tempRoot(t);
  await mkdir(join(root, '20261213-190000'));
  await writeFile(join(root, '20261213-190000', 'decision.json'), JSON.stringify({
    risk: 'normal',
    terminalResult: { status: 'failed' },
    selection: { worker: { id: 'codex-sol' }, acceptance: { id: 'agy-neon' } },
    collectedAt: new Date(+now - 2_000).toISOString(),
  }));
  await writeFile(join(root, '20261213-190000', 'run.jsonl'), JSON.stringify({ type: 'startup_error' }) + '\n');

  await mkdir(join(root, '20261213-190100'));
  await writeFile(join(root, '20261213-190100', 'decision.json'), JSON.stringify({
    risk: 'normal',
    terminalResult: { status: 'failed' },
    selection: { worker: { id: 'codex-sol' }, acceptance: { id: 'agy-neon' } },
    collectedAt: new Date(+now - 1_000).toISOString(),
  }));
  await writeFile(join(root, '20261213-190100', 'run.jsonl'), [
    JSON.stringify({ status: { activeExecutions: [{ node: 'worker', execution: 'w1' }] } }),
    JSON.stringify({ node: 'acceptance', signal: { verdict: 'rejected' } }),
  ].join('\n') + '\n');

  const loaded = await readHistory(root);
  assert.equal(laneStats(loaded, lane('codex-sol'), 'worker', 'normal').n, 1);
  assert.equal(laneStats(loaded, lane('agy-neon'), 'reviewer', 'normal').n, 1);

  const makeFailures = (ageMs) => Array.from({ length: 5 }, (_, index) => ({
    risk: 'normal',
    workerRan: true,
    terminalResult: { status: 'failed', reason: 'worker_failed' },
    selection: { worker: { id: 'codex-sol' }, acceptance: { id: 'agy-neon' } },
    collectedAt: new Date(+now - ageMs - (4 - index) * 60_000).toISOString(),
  }));
  const lanes = [
    { ...lane('codex-sol'), roles: ['worker'] },
    { ...lane('agy-neon'), roles: ['reviewer'] },
  ];
  const stillBlocked = choose({ lanes, history: makeFailures(86_400_000) });
  assert.equal(stillBlocked.blocked, true);
  assert.match(stillBlocked.reason, /codex-sol \(worker, codex\): low-acceptance/);

  const recovered = choose({ lanes, history: makeFailures(86_400_001) });
  assert.equal(recovered.blocked, false);
  assert.equal(recovered.worker.id, 'codex-sol');
});

test('history keeps missing log role evidence uncertain (null) and filters quota samples by role execution', async (t) => {
  const root = await tempRoot(t);
  await mkdir(join(root, '20261213-191000'));
  await writeFile(join(root, '20261213-191000', 'decision.json'), JSON.stringify({
    risk: 'normal',
    terminalResult: { status: 'failed', reason: 'worker_failed' },
    selection: { worker: { id: 'codex-sol' }, acceptance: { id: 'agy-neon' } },
    collectedAt: new Date(+now - 3_000).toISOString(),
  }));
  await writeFile(join(root, '20261213-191000', 'run.jsonl'), JSON.stringify({ type: 'unrecognized_event' }) + '\n');

  const loaded = await readHistory(root);
  assert.equal(loaded[0].workerRan, null);
  assert.equal(loaded[0].reviewerVerdict, null);
  assert.equal(laneStats(loaded, lane('codex-sol'), 'worker', 'normal').n, 1);
  assert.equal(laneStats(loaded, lane('codex-sol'), 'worker', 'normal').success, 0);
  assert.equal(laneStats(loaded, lane('agy-neon'), 'reviewer', 'normal').n, 0);

  const setupFailures = Array.from({ length: 3 }, (_, index) => ({
    risk: 'normal',
    terminalResult: { status: 'failed', reason: 'setup_failed' },
    selection: { worker: { id: 'codex-sol' }, acceptance: { id: 'agy-neon' } },
    quotaDelta: { scope: 'shared-provider-window', worker: { five: 25, week: 25 }, reviewer: { five: 25, week: 25 } },
    collectedAt: new Date(+now - (3 - index) * 1_000).toISOString(),
  }));
  assert.equal(laneStats(setupFailures, lane('codex-sol'), 'worker', 'normal').measured, 0);
  assert.equal(laneStats(setupFailures, lane('codex-sol'), 'worker', 'normal').five, null);
  assert.equal(laneStats(setupFailures, lane('agy-neon'), 'reviewer', 'normal').measured, 0);
  assert.equal(laneStats(setupFailures, lane('agy-neon'), 'reviewer', 'normal').five, null);

  const workerOnlyFailures = Array.from({ length: 3 }, (_, index) => ({
    risk: 'normal',
    terminalResult: { status: 'failed', reason: 'worker_failed' },
    selection: { worker: { id: 'codex-sol' }, acceptance: { id: 'agy-neon' } },
    quotaDelta: { scope: 'shared-provider-window', worker: { five: 10, week: 5 }, reviewer: { five: 30, week: 30 } },
    collectedAt: new Date(+now - (3 - index) * 1_000).toISOString(),
  }));
  const workerStats = laneStats(workerOnlyFailures, lane('codex-sol'), 'worker', 'normal');
  const reviewerStats = laneStats(workerOnlyFailures, lane('agy-neon'), 'reviewer', 'normal');
  assert.equal(workerStats.measured, 3);
  assert.equal(workerStats.five, 10);
  assert.equal(reviewerStats.measured, 0);
  assert.equal(reviewerStats.five, null);
});
