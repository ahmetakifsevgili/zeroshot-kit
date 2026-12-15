import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendEvent, readEvents } from '../lib/ledger.mjs';

const taskId = 'T-20261214-030000-ab12';
const event = (event_id, title = event_id) => ({
  schema: 'team-event/1',
  event_id,
  ts: '2026-12-14T03:00:00Z',
  task_id: taskId,
  source: 'manual',
  state: 'submitted',
  title,
});

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'zs-ledger-spool-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, ledger: join(dir, 'events.jsonl') };
}

test('lock timeout spools event; next writer merges it before its own event', async (t) => {
  const { ledger } = await setup(t);
  await writeFile(`${ledger}.lock`, 'held\n');
  const result = await appendEvent(event('spooled'), { path: ledger, lockTimeoutMs: 20 });
  assert.deepEqual(result, { ok: true, warning: 'spooled: lock busy' });
  const files = await readdir(ledger.replace(/events\.jsonl$/, ''));
  const spool = files.find((name) => name.startsWith('events.jsonl.spool-'));
  assert.ok(spool);
  assert.match(spool, /\.spool-\d+-[0-9a-f]{8}\.jsonl$/);

  await rm(`${ledger}.lock`);
  assert.deepEqual(await appendEvent(event('next'), { path: ledger }), { ok: true });
  const { events, invalid } = await readEvents(ledger);
  assert.equal(invalid, 0);
  assert.deepEqual(events.map((item) => item.event_id), ['spooled', 'next']);
  await assert.rejects(readFile(join(ledger, spool)), { code: 'ENOENT' });
});

test('unreadable spool is retained and does not block a locked append', async (t) => {
  const { dir, ledger } = await setup(t);
  const unreadableSpool = `${ledger}.spool-1-00000000.jsonl`;
  await mkdir(unreadableSpool);
  const result = await appendEvent(event('after-directory'), { path: ledger });
  assert.equal(result.ok, true);
  assert.deepEqual(await readdir(unreadableSpool), []);
  assert.deepEqual((await readEvents(ledger)).events.map((item) => item.event_id), ['after-directory']);
  assert.equal((await readdir(dir)).includes('events.jsonl.spool-1-00000000.jsonl'), true);
});

test('reader returns main ledger events followed by ordered spool events', async (t) => {
  const { ledger } = await setup(t);
  await writeFile(ledger, `${JSON.stringify(event('main'))}\n`);
  await writeFile(`${ledger}.spool-3-ffffffff.jsonl`, `${JSON.stringify(event('spool-b'))}\n`);
  await writeFile(`${ledger}.spool-2-ffffffff.jsonl`, `${JSON.stringify(event('spool-a'))}\n`);
  const { events, invalid } = await readEvents(ledger);
  assert.equal(invalid, 0);
  assert.deepEqual(events.map((item) => item.event_id), ['main', 'spool-a', 'spool-b']);
});

test('concurrent short-timeout appenders preserve every unique event across ledger and spools', async (t) => {
  const { ledger } = await setup(t);
  const results = await Promise.all(Array.from({ length: 4 }, async (_, worker) => Promise.all(
    Array.from({ length: 10 }, (_, index) => appendEvent(event(`w${worker}-${index}`), {
      path: ledger,
      lockTimeoutMs: 5,
    })),
  )));
  assert.ok(results.flat().every((result) => result.ok));
  const { events, invalid } = await readEvents(ledger);
  assert.equal(invalid, 0);
  assert.equal(events.length, 40);
  assert.equal(new Set(events.map((item) => item.event_id)).size, 40);
});
