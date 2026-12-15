import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { defaultConfig, readConfig, zeroshotEnv } from '../lib/config.mjs';
import { main as teamMain } from '../bin/team.mjs';
import { appendEvent, newTaskId, readEvents, validateEvent } from '../lib/ledger.mjs';
import { parseQuota } from '../lib/quota.mjs';
import { rankLanes, selectLanes } from '../lib/route.mjs';
import { runOptions, runTask } from '../lib/run.mjs';

const config = await readConfig(defaultConfig);
const graph = await readFile(new URL('../fixtures/software-change.none.graph.json', import.meta.url), 'utf8');
const now = new Date('2026-12-14T03:00:00.000Z');
const quota = parseQuota('codex: 5h=3% | weekly=51% | reset=00:14 | status=OK | wreset=2026-12-19 19:47\nantigravity: 5h=20% | weekly=62% | reset=09:21 | status=OK | wreset=2026-12-19 18:00');
const task = { title: 'Trace metrics task', input: 'fixtures/input.json', cwd: '.' };
const plan = async () => ({ command: 'npm test', source: 'package.json' });
async function tempRoot(t) {
  const path = await mkdtemp(join(tmpdir(), 'trace-metrics-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
function event(state, span, parent) {
  return { task_id: newTaskId(now), source: 'manual', state, title: state, ts: now.toISOString(), schema: 'team-event/1', event_id: span,
    trace_id: 'a'.repeat(32), span_id: span, ...(parent ? { parent_span_id: parent } : {}) };
}

test('ledger validates optional trace and metric fields while keeping old records valid', () => {
  const old = event('submitted', 'b'.repeat(16));
  delete old.trace_id; delete old.span_id;
  assert.equal(validateEvent(old).ok, true);
  assert.equal(validateEvent({ ...old, trace_id: 'A'.repeat(32) }).ok, false);
  assert.equal(validateEvent({ ...old, duration_ms: 1.5 }).ok, false);
  assert.equal(validateEvent({ ...old, turns: -1 }).ok, false);
  assert.equal(validateEvent({ ...old, quota_delta: { five: '3' } }).ok, false);
  assert.equal(validateEvent({ ...old, trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16), parent_span_id: 'c'.repeat(16), duration_ms: 0, turns: 2, quota_delta: { five: 1, week: 2 } }).ok, true);
});

test('foreground run shares trace identifiers, records duration and writer turns in ledger and decision', async (t) => {
  const dir = await tempRoot(t), ledger = join(dir, 'events.jsonl');
  const env = zeroshotEnv(config, { TEAM_LEDGER: ledger, TEAM_TRACE_ID: 'a'.repeat(32), TEAM_PARENT_SPAN_ID: 'b'.repeat(16) });
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    setImmediate(() => {
      child.stdout.end([JSON.stringify({ runId: 'trace-run', status: { activeExecutions: [{ node: 'worker', execution: 'writer-1' }, { node: 'worker', execution: 'writer-2' }] } }),
        JSON.stringify({ terminalResult: { status: 'succeeded' } })].join('\n'));
      child.stderr.end(); child.emit('close', 0, null);
    });
    return child;
  };
  const result = await runTask(config, task, runOptions({}), { env, quota, now, clock: () => now, redact: (s) => s }, selection,
    { capture: async () => graph, spawn, runsRoot: join(dir, 'runs'), resolvePlan: plan });
  const { events, invalid } = await readEvents(ledger);
  assert.equal(invalid, 0);
  assert.ok(events.every((e) => e.trace_id === 'a'.repeat(32) && e.parent_span_id === 'b'.repeat(16)));
  assert.ok(events.every((e) => e.span_id === events[0].span_id));
  const terminal = events.at(-1);
  assert.equal(terminal.duration_ms, 0);
  assert.equal(terminal.turns, 2);
  assert.equal(terminal.quota_delta, undefined);
  const decision = JSON.parse(await readFile(join(result.runDir, 'decision.json'), 'utf8'));
  assert.deepEqual(decision.metrics, { durationMs: 0, turns: 2, traceId: 'a'.repeat(32) });
});

test('team trace prints nested spans and exits 1 when trace is absent', async (t) => {
  const dir = await tempRoot(t), ledger = join(dir, 'events.jsonl');
  await appendEvent(event('submitted', 'b'.repeat(16)), { path: ledger, now });
  await appendEvent(event('completed', 'c'.repeat(16), 'b'.repeat(16)), { path: ledger, now });
  let output = '';
  const originalWrite = process.stdout.write;
  process.stdout.write = function (chunk, ...args) { output += chunk; const callback = args.find((arg) => typeof arg === 'function'); callback?.(); return true; };
  try {
    assert.equal(await teamMain(['trace', 'a'.repeat(32), '--ledger', ledger]), 0);
    assert.match(output, /submitted submitted\n  completed completed/);
    assert.equal(await teamMain(['trace', 'd'.repeat(32), '--ledger', ledger]), 1);
  } finally { process.stdout.write = originalWrite; }
});
