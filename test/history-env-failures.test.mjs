import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultConfig, readConfig } from '../lib/config.mjs';
import { laneStats } from '../lib/history.mjs';
import { chooseLanes } from '../lib/route.mjs';
import { parseQuota } from '../lib/quota.mjs';

const config = await readConfig(defaultConfig);
const lane = (id) => config.lanes.find((candidate) => candidate.id === id);

function failedDecision(reason, { role = 'worker', context, failures, decisionReason } = {}) {
  const decision = {
    risk: 'normal',
    collectedAt: '2026-12-15T12:00:00.000Z',
    terminalResult: { status: 'failed', reason, ...(context !== undefined && { context }) },
    selection: { [role === 'worker' ? 'worker' : 'acceptance']: { id: 'codex-sol' } },
    ...(failures !== undefined && { failures }),
    ...(decisionReason !== undefined && { reason: decisionReason }),
  };
  if (role === 'worker') decision.workerRan = true;
  else decision.reviewerVerdict = true;
  return decision;
}

function successDecision(role = 'worker') {
  return {
    risk: 'normal', firstPass: true,
    collectedAt: '2026-12-15T12:00:00.000Z',
    terminalResult: { status: 'succeeded' },
    selection: { [role === 'worker' ? 'worker' : 'acceptance']: { id: 'codex-sol' } },
    ...(role === 'worker' ? { workerRan: true } : { reviewerVerdict: true }),
  };
}

test('source-guard failures are excluded from worker and reviewer outcome statistics', () => {
  for (const role of ['worker', 'reviewer']) {
    const terminalReason = failedDecision('kaynak depo kirlendi', { role });
    const decisionReason = failedDecision('tests_failed', { role, decisionReason: 'kaynak depo kirlendi' });
    for (const decision of [terminalReason, decisionReason]) {
      const stats = laneStats([decision], lane('codex-sol'), role, 'normal');
      assert.equal(stats.n, 0);
      assert.equal(stats.lastRunAt, null);
    }
  }
});

test('provider teardown failures are excluded while real test failures remain counted', () => {
  const providerFailure = failedDecision('worker_failed', {
    context: { failures: ['provider failure: process teardown failed'] },
  });
  assert.equal(laneStats([providerFailure], lane('codex-sol'), 'worker', 'normal').n, 0);

  const testsFailed = failedDecision('tests_failed');
  assert.equal(laneStats([testsFailed], lane('codex-sol'), 'worker', 'normal').n, 1);
  assert.equal(laneStats([testsFailed], lane('codex-sol'), 'worker', 'normal').success, 0);
});

test('source-guard failures do not trigger low-acceptance lane exclusion', () => {
  const failures = Array.from({ length: 5 }, () => failedDecision('kaynak depo kirlendi'));
  const history = [...failures, successDecision()];
  const stats = laneStats(history, lane('codex-sol'), 'worker', 'normal');
  assert.equal(stats.n, 1);
  assert.equal(stats.success, 1);

  const quota = parseQuota([
    'codex: 5h=12% | weekly=40% | reset=22:00 | status=OK | wreset=2026-12-19 20:00',
    'antigravity: 5h=20% | weekly=30% | reset=23:00 | status=OK | wreset=2026-12-18 20:00',
  ].join('\n'));
  const selection = chooseLanes({ lanes: [lane('codex-sol'), lane('agy-neon')], quota, history, now: new Date('2026-12-15T12:00:00.000Z') });
  assert.ok(selection.worker, 'a writer should remain eligible');
  assert.doesNotMatch(selection.reason, /codex-sol \(worker, codex\): low-acceptance/);
});
