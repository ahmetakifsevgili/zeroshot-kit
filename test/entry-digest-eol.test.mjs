import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { removeDirWithRetry } from './cleanup.mjs';
import { testEntryDigest } from '../lib/test-gate.mjs';

function dirWith(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'zs-entry-eol-'));
  t.after(() => removeDirWithRetry(dir));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

test('entry digest ignores CRLF vs LF and a BOM (autocrlf worktree checkout)', async (t) => {
  const lf = dirWith(t, {
    'zs-kit.json': '{\n  "testCommand": "npm test",\n  "testTimeout": 120\n}\n',
    'package.json': '{\n  "scripts": { "test": "node --test" }\n}\n',
  });
  const crlf = dirWith(t, {
    'zs-kit.json': '\uFEFF{\r\n  "testCommand": "npm test",\r\n  "testTimeout": 120\r\n}\r\n',
    'package.json': '{\r\n  "scripts": { "test": "node --test" }\r\n}\r\n',
  });
  assert.equal(await testEntryDigest(crlf), await testEntryDigest(lf));
});

test('entry digest still changes when the test command changes', async (t) => {
  const a = dirWith(t, { 'zs-kit.json': '{"testCommand":"npm test"}\n' });
  const b = dirWith(t, { 'zs-kit.json': '{"testCommand":"node -e 0"}\n' });
  assert.notEqual(await testEntryDigest(a), await testEntryDigest(b));
});
