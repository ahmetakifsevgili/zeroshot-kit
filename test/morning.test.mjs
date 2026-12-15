import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildMorningReport, parseFrontmatter, runMorning } from '../lib/morning.mjs';
import { runMorningCommand } from '../bin/team.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const now = new Date('2026-12-15T08:00:00.000Z');

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'zs-morning-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function event(task_id, state, ts, title, summary) {
  return { schema: 'team-event/1', event_id: `${task_id}-${state}`, ts, task_id, source: 'manual', state, title, ...(summary ? { summary } : {}) };
}

test('frontmatter parses BOM, quoted and plain scalar values and ignores missing blocks', () => {
  assert.deepEqual(parseFrontmatter('\uFEFF---\nstatus: "oneri"\ntitle: Plain\n---\nbody'), { status: 'oneri', title: 'Plain' });
  assert.equal(parseFrontmatter('status: açık'), null);
});

test('report includes filtered task states, vault records, lane stats and failure truncation', async (t) => {
  const dir = await temp(t);
  const ledger = join(dir, 'events.jsonl');
  const inside = '2026-12-15T07:30:00.000Z';
  const outside = '2026-12-14T06:00:00.000Z';
  const events = [
    event('T-20261215-073000-0001', 'completed', inside, 'Bitti'),
    event('T-20261215-073100-0002', 'failed', inside, 'Bozuldu', 'x'.repeat(140)),
    event('T-20261215-073200-0003', 'working', inside, 'Sürüyor'),
    event('T-20261214-060000-0004', 'completed', outside, 'Eski'),
  ];
  await writeFile(ledger, events.map(JSON.stringify).join('\n'));
  const vault = join(dir, 'vault');
  await mkdir(join(vault, 'Proposals'), { recursive: true });
  await mkdir(join(vault, 'Papercuts'), { recursive: true });
  await writeFile(join(vault, 'Proposals', 'P-1 - Yeni fikir.md'), '---\nstatus: oneri\n---\n');
  await writeFile(join(vault, 'Proposals', 'P-2 - Kabul.md'), '---\nstatus: onaylandi\n---\n');
  await writeFile(join(vault, 'Papercuts', '2026-12-14 - Kırık kapı.md'), '\uFEFF---\nstatus: açık\n---\n');
  await writeFile(join(vault, 'Papercuts', '2026-12-14 - Çözülmüş.md'), '---\nstatus: çözüldü\n---\n');
  await writeFile(join(vault, 'Papercuts', 'durum yok.md'), 'başlık');
  const runs = join(dir, 'runs');
  for (const [id, lane, status, firstPass] of [['one', 'lane-a', 'succeeded', true], ['two', 'lane-a', 'failed', false], ['three', 'lane-b', 'succeeded', true]]) {
    await mkdir(join(runs, id), { recursive: true });
    await writeFile(join(runs, id, 'decision.json'), JSON.stringify({
      collectedAt: now.toISOString(), terminalResult: { status }, firstPass,
      selection: { worker: { id: lane } }, workerRan: true,
    }));
  }
  const result = await runMorning({ ledger, vault, runs, out: join(dir, 'out.md'), since: '24h', now });
  const report = await readFile(result.out, 'utf8');
  assert.match(report, /Son 24h içinde: 1 bitti, 1 başarısız, 1 sürüyor\./);
  assert.match(report, /Bozuldu: x{120}(?!x)/);
  assert.match(report, /P-1: Yeni fikir/);
  assert.doesNotMatch(report, /P-2/);
  assert.match(report, /Kırık kapı/);
  assert.doesNotMatch(report, /Çözülmüş|durum yok/);
  assert.match(report, /lane-a: 2 iş, 1 ilk denemede geçti \(%50\)/);
  assert.match(report, /lane-b: 1 iş, 1 ilk denemede geçti \(%100\)/);
  assert.ok(report.split('\n').length <= 60);
});

test('empty sources and quota reader failure get the specified messages', async () => {
  const report = buildMorningReport({
    now, sinceLabel: '24h', tasks: [], proposals: [], papercuts: [], lanes: [],
    quotaRequested: true, quota: {}, quotaFailed: true,
  });
  assert.match(report, /Onay bekleyen öneri yok\./);
  assert.match(report, /Açık sorun yok\./);
  assert.match(report, /Son 7 günde koşu yok\./);
  assert.match(report, /Kota okunamadı\./);
});

test('CLI handler creates report and prints its path', async (t) => {
  const dir = await temp(t);
  const out = join(dir, 'nested', 'morning.md');
  let printed = '';
  assert.equal(await runMorningCommand(['--ledger', join(dir, 'missing.jsonl'), '--vault', join(dir, 'empty-vault'), '--runs', join(dir, 'empty-runs'), '--out', out, '--now', now.toISOString()], (text) => { printed += text; }), 0);
  assert.equal(printed.trim(), out);
  assert.match(await readFile(out, 'utf8'), /# Sabah özeti - 2026-12-15/);
});

test('invalid --since is a usage error', async (t) => {
  const dir = await temp(t);
  await assert.rejects(runMorning({ ledger: null, vault: dir, runs: dir, out: join(dir, 'x'), since: 'bad', now }), { code: 'MORNING_USAGE' });
});
