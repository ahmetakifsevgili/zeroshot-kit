import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { defaultConfig, readConfig } from '../lib/config.mjs';
import { laneStats, readHistory } from '../lib/history.mjs';
import { estimateRunCost } from '../lib/pricing.mjs';
import { parseQuota, sampleQuota } from '../lib/quota.mjs';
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

function record(id, firstPass, { risk = 'normal', role = 'worker', five = 1, week = 1 } = {}) {
  return {
    risk, firstPass, terminalResult: { status: 'succeeded' },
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
  assert.equal(laneStats([record('codex-sol', undefined)], lane('codex-sol'), 'worker', 'normal').n, 0);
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
