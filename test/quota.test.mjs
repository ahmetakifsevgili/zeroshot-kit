import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crossedFiveHourReset, parseQuota, readQuota, sampleQuota } from '../lib/quota.mjs';
import { rankLanes } from '../lib/route.mjs';

const quotaText = 'codex: 5h=10% | weekly=30% | reset=14:30 | status=OK | wreset=2026-12-19 19:47';
const iso = (minute) => new Date(2026, 11, 14, 14, minute).toISOString();

test('quota reads default to 110 seconds and cap longer overrides', async () => {
  for (const [timeoutMs, expected] of [[undefined, 110_000], [125_000, 110_000], [30_000, 30_000]]) {
    const quota = await readQuota({ quotaCmd: 'fixture-quota', timeoutMs }, async (...args) => {
      assert.deepEqual(args, ['fixture-quota', [], { timeout: expected }]);
      return quotaText;
    });
    assert.equal(quota.codex.h5, 10);
  }
});

test('a five-hour reset during collection expires the observed window', () => {
  const quota = parseQuota(quotaText);
  const snapshot = { quota, observedAt: iso(29), collectedAt: iso(31) };
  const lane = { id: 'worker', enabled: true, roles: ['worker'], quotaRow: 'codex' };
  assert.equal(crossedFiveHourReset(snapshot), true);
  assert.equal(crossedFiveHourReset({ ...snapshot, observedAt: iso(31) }), false);
  const { workers } = rankLanes({ ...snapshot, now: new Date(iso(31)), lanes: [lane] });
  assert.deepEqual(workers.available, []);
  assert.match(workers.reasons[0], /expired-window/);
});

test('quota sampling rejects the crossed five-hour window and retains the weekly window', () => {
  const before = { quota: parseQuota(quotaText), observedAt: iso(27), collectedAt: iso(28) };
  const quota = parseQuota(quotaText.replace('10%', '12%').replace('30%', '31%'));
  const after = { quota, observedAt: iso(29), collectedAt: iso(31) };
  assert.deepEqual(sampleQuota(before, after, 'codex'), { five: null, week: 1 });
});
