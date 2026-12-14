import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDuration } from '../src/duration.mjs';

test('parseDuration parses single-unit durations', () => {
  assert.equal(parseDuration('2h'), 7200);
  assert.equal(parseDuration('45m'), 2700);
  assert.equal(parseDuration('90s'), 90);
});
