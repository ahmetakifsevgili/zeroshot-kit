import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeWhitespace } from '../src/text.mjs';

test('normalizeWhitespace collapses whitespace', () => {
  assert.equal(normalizeWhitespace('  hello   world  '), 'hello world');
});
