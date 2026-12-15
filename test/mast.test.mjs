import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyFailure } from '../lib/mast.mjs';
import { buildMorningReport } from '../lib/morning.mjs';

test('classifies terminal failure decisions by ordered MAST rules', () => {
  const fixtures = [
    [{ terminalResult: { status: 'failed', reason: 'setup_failed' } }, 'spec_design'],
    [{ terminalResult: { status: 'failed', reason: 'scope_guard_rejected' } }, 'inter_agent'],
    [{ terminalResult: { status: 'failed', reason: 'tests_failed' } }, 'verification'],
  ];
  for (const [decision, category] of fixtures) assert.equal(classifyFailure(decision).category, category);
  assert.equal(classifyFailure({ terminalResult: { status: 'succeeded' } }), null);
  assert.equal(classifyFailure({ nonsense: true }).category, 'unknown');
});

test('morning report counts failure categories and omits section with no failures', () => {
  const base = { now: new Date('2026-12-15T08:00:00Z'), sinceLabel: '24h', proposals: [], papercuts: [], lanes: [], quotaRequested: false };
  const report = buildMorningReport({ ...base, tasks: [
    { state: 'failed', run_id: 'a' }, { state: 'failed', run_id: 'b' }, { state: 'failed', run_id: 'c' },
  ], failureDecisions: {
    a: { terminalResult: { status: 'failed', reason: 'setup_failed' } },
    b: { terminalResult: { status: 'failed', reason: 'review_rejected' } },
    c: { terminalResult: { status: 'failed', reason: 'tests_failed' } },
  } });
  assert.match(report, /## Hata türleri \(MAST\)[\s\S]*- Şartname\/kurulum: 1[\s\S]*- Ajanlar arası uyumsuzluk: 1[\s\S]*- Doğrulama: 1[\s\S]*- Bilinmeyen: 0/);
  assert.doesNotMatch(buildMorningReport({ ...base, tasks: [] }), /## Hata türleri \(MAST\)/);
});
