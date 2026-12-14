import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readQuota } from '../lib/quota.mjs';
import { removeDirWithRetry } from './cleanup.mjs';

const okText = 'codex: 5h=10% | weekly=30% | reset=14:30 | status=OK | wreset=2026-12-19 19:47';
const degradedText = okText.replace('status=OK', 'status=UNKNOWN');
const t0 = Date.UTC(2026, 11, 14, 14, 0);

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'zs-quota-cache-test-'));
  t.after(() => removeDirWithRetry(dir));
  return join(dir, 'quota-cache.json');
}

function counting(text) {
  const calls = [];
  const capture = async (...args) => {
    calls.push(args);
    return typeof text === 'function' ? text(calls.length) : text;
  };
  return { calls, capture };
}

test('a fresh cache entry is served without running the quota command', async (t) => {
  const cachePath = await fixture(t);
  const first = counting(okText);
  await readQuota({ quotaCmd: 'fixture-quota', cacheSec: 90, cachePath, now: t0 }, first.capture);
  assert.equal(first.calls.length, 1);

  const second = counting(() => { throw new Error('must not run'); });
  const quota = await readQuota({ quotaCmd: 'fixture-quota', cacheSec: 90, cachePath, now: t0 + 30_000 }, second.capture);
  assert.equal(second.calls.length, 0);
  assert.equal(quota.codex.h5, 10);
});

test('an expired cache entry runs the command and replaces the cache with a good reading', async (t) => {
  const cachePath = await fixture(t);
  await readQuota({ quotaCmd: 'fixture-quota', cacheSec: 90, cachePath, now: t0 }, counting(okText).capture);

  const refreshed = okText.replace('10%', '12%');
  const expired = counting(refreshed);
  const quota = await readQuota({ quotaCmd: 'fixture-quota', cacheSec: 90, cachePath, now: t0 + 91_000 }, expired.capture);
  assert.equal(expired.calls.length, 1);
  assert.equal(quota.codex.h5, 12);

  const later = counting(() => { throw new Error('must not run'); });
  const cached = await readQuota({ quotaCmd: 'fixture-quota', cacheSec: 90, cachePath, now: t0 + 100_000 }, later.capture);
  assert.equal(later.calls.length, 0);
  assert.equal(cached.codex.h5, 12);
});

test('a degraded reading is returned as-is and does not overwrite the good cache', async (t) => {
  const cachePath = await fixture(t);
  await readQuota({ quotaCmd: 'fixture-quota', cacheSec: 90, cachePath, now: t0 }, counting(okText).capture);
  const before = await readFile(cachePath, 'utf8');

  const degraded = counting(degradedText);
  const quota = await readQuota({ quotaCmd: 'fixture-quota', cacheSec: 90, cachePath, now: t0 + 120_000 }, degraded.capture);
  assert.equal(quota.codex.status, 'UNKNOWN');
  assert.equal(await readFile(cachePath, 'utf8'), before);

  // The good cache is expired and was not replaced, so the next call runs the command again.
  const again = counting(okText);
  const recovered = await readQuota({ quotaCmd: 'fixture-quota', cacheSec: 90, cachePath, now: t0 + 121_000 }, again.capture);
  assert.equal(again.calls.length, 1);
  assert.equal(recovered.codex.status, 'OK');
});

test('a reading with no usable row is not cached when there is no good cache', async (t) => {
  const cachePath = await fixture(t);
  const first = counting(degradedText);
  await readQuota({ quotaCmd: 'fixture-quota', cacheSec: 90, cachePath, now: t0 }, first.capture);
  await readQuota({ quotaCmd: 'fixture-quota', cacheSec: 90, cachePath, now: t0 + 1_000 }, first.capture);
  assert.equal(first.calls.length, 2);
});

test('cacheSec 0 disables reads and writes', async (t) => {
  const cachePath = await fixture(t);
  const run = counting(okText);
  await readQuota({ quotaCmd: 'fixture-quota', cacheSec: 0, cachePath, now: t0 }, run.capture);
  await readQuota({ quotaCmd: 'fixture-quota', cacheSec: 0, cachePath, now: t0 + 1_000 }, run.capture);
  assert.equal(run.calls.length, 2);
  await assert.rejects(readFile(cachePath, 'utf8'), { code: 'ENOENT' });
});

test('a corrupt cache file falls back to running the command', async (t) => {
  const cachePath = await fixture(t);
  await writeFile(cachePath, '{ not json');
  const run = counting(okText);
  const quota = await readQuota({ quotaCmd: 'fixture-quota', cacheSec: 90, cachePath, now: t0 }, run.capture);
  assert.equal(run.calls.length, 1);
  assert.equal(quota.codex.h5, 10);

  await writeFile(cachePath, JSON.stringify({ savedAt: 'not a date', text: okText }));
  const fallback = counting(okText);
  await readQuota({ quotaCmd: 'fixture-quota', cacheSec: 90, cachePath, now: t0 }, fallback.capture);
  assert.equal(fallback.calls.length, 1);
});
