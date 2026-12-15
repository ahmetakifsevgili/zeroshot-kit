import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

test('setup-env overrides pre-set TEAM_LEDGER with a temp file under os.tmpdir()', () => {
  const fakeRealLedger = join(tmpdir(), 'zs-fake-real-ledger', 'events.jsonl');
  const out = execFileSync(
    process.execPath,
    ['--import', './test/setup-env.mjs', '-e', 'process.stdout.write(process.env.TEAM_LEDGER)'],
    {
      env: { ...process.env, TEAM_LEDGER: fakeRealLedger, ZS_TEST_LEDGER: '' },
      encoding: 'utf8',
    },
  );
  assert.notEqual(out, fakeRealLedger);
  assert.ok(resolve(out).startsWith(resolve(tmpdir())));
});

test('setup-env honors ZS_TEST_LEDGER when set', () => {
  const fakeRealLedger = join(tmpdir(), 'zs-fake-real-ledger', 'events.jsonl');
  const overrideLedger = join(tmpdir(), 'zs-explicit-test-ledger.jsonl');
  const out = execFileSync(
    process.execPath,
    ['--import', './test/setup-env.mjs', '-e', 'process.stdout.write(process.env.TEAM_LEDGER)'],
    {
      env: { ...process.env, TEAM_LEDGER: fakeRealLedger, ZS_TEST_LEDGER: overrideLedger },
      encoding: 'utf8',
    },
  );
  assert.equal(out, overrideLedger);
});
