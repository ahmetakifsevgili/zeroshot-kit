import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTestCounts } from '../lib/improve.mjs';

test('parseTestCounts counts agent-kit PASS/FAIL lines with exit 1', () => {
  const out = 'PASS a\nPASS b\nFAIL c - boom\n';
  assert.deepEqual(parseTestCounts(out, '', 1), { pass: 2, fail: 1, exitCode: 1 });
});

test('parseTestCounts counts all-PASS agent-kit output with exit 0 and nonzero exit', () => {
  const out = 'PASS a\nPASS b\n';
  assert.deepEqual(parseTestCounts(out, '', 0), { pass: 2, fail: 0, exitCode: 0 });
  assert.deepEqual(parseTestCounts(out, '', 1), { pass: 2, fail: 1, exitCode: 1 });
});

test('parseTestCounts handles CRLF line endings and leading whitespace', () => {
  const out = '  PASS first\r\nPASS second\r\n  FAIL third - bad\r\n';
  assert.deepEqual(parseTestCounts(out, '', 1), { pass: 2, fail: 1, exitCode: 1 });
});

test('parseTestCounts parses node --test summary with and without icon prefix', () => {
  assert.deepEqual(parseTestCounts('ℹ pass 12\nℹ fail 0\n', '', 0), { pass: 12, fail: 0, exitCode: 0 });
  assert.deepEqual(parseTestCounts('  pass 7\r\n  fail 2\r\n', '', 1), { pass: 7, fail: 2, exitCode: 1 });
});

test('parseTestCounts ignores arbitrary log lines containing pass/fail numbers', () => {
  const log = 'will pass 3 items to fail 2\n';
  assert.deepEqual(parseTestCounts(log, '', 0), { pass: null, fail: null, exitCode: 0 });
  assert.deepEqual(parseTestCounts(log, '', 1), { pass: null, fail: null, exitCode: 1 });
});

test('parseTestCounts preserves Pester summary parsing', () => {
  assert.deepEqual(parseTestCounts('Passed: 5, Failed: 1\n', '', 1), { pass: 5, fail: 1, exitCode: 1 });
  assert.deepEqual(parseTestCounts('Tests passed: 8, Tests failed: 0\n', '', 0), { pass: 8, fail: 0, exitCode: 0 });
});
