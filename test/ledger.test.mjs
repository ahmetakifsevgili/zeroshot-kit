import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runAcceptance } from '../lib/accept.mjs';
import { runBatch } from '../lib/batch.mjs';
import { defaultConfig, readConfig, zeroshotEnv } from '../lib/config.mjs';
import {
  appendEvent, DEFAULT_LEDGER_PATH, foldTasks, ledgerPath, newTaskId, readEvents, validateEvent,
} from '../lib/ledger.mjs';
import { parseQuota } from '../lib/quota.mjs';
import { rankLanes, selectLanes } from '../lib/route.mjs';
import { runOptions, runTask } from '../lib/run.mjs';

const config = await readConfig(defaultConfig);
const graph = await readFile(new URL('../fixtures/software-change.none.graph.json', import.meta.url), 'utf8');
const validFixturePath = fileURLToPath(new URL('../fixtures/contract/valid.jsonl', import.meta.url));
const invalidFixturePath = fileURLToPath(new URL('../fixtures/contract/invalid.jsonl', import.meta.url));
const teamBinPath = fileURLToPath(new URL('../bin/team.mjs', import.meta.url));

const quota = parseQuota([
  'codex: 5h=3% | weekly=51% | reset=00:14 | status=OK | wreset=2026-12-19 19:47',
  'antigravity: 5h=20% | weekly=62% | reset=09:21 | status=OK | wreset=2026-12-19 18:00',
].join('\n'));
const now = new Date('2026-12-14T03:00:00.000Z');
const task = { title: 'Ledger test task', input: 'fixtures/input.json', cwd: '.' };
const fixturePlan = async () => ({ command: 'npm test', source: 'package.json' });

async function tempRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'zs-kit-ledger-test-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

test('newTaskId formats UTC timestamp with 4 lowercase hex chars and ledgerPath respects TEAM_LEDGER', () => {
  const fixedNow = new Date('2026-12-14T03:05:09.123Z');
  const fakeRandom = { randomBytes: () => Buffer.from([0xab, 0x0f]) };
  assert.equal(newTaskId(fixedNow, fakeRandom), 'T-20261214-030509-ab0f');
  assert.match(newTaskId(), /^T-\d{8}-\d{6}-[0-9a-f]{4}$/);

  assert.equal(ledgerPath({}), DEFAULT_LEDGER_PATH);
  assert.equal(ledgerPath({ TEAM_LEDGER: 'off' }), null);
  assert.equal(ledgerPath({ TEAM_LEDGER: 'OFF' }), null);
  assert.equal(ledgerPath({ TEAM_LEDGER: 'C:\\temp\\custom.jsonl' }), 'C:\\temp\\custom.jsonl');
});

test('validateEvent accepts every line in fixtures/contract/valid.jsonl and rejects every line in invalid.jsonl', async () => {
  const validLines = (await readFile(validFixturePath, 'utf8')).trim().split(/\r?\n/);
  assert.ok(validLines.length >= 4);
  for (const line of validLines) {
    const res = validateEvent(JSON.parse(line));
    assert.equal(res.ok, true, `Expected valid line to pass: ${line} -> ${res.errors.join('; ')}`);
  }

  const invalidLines = (await readFile(invalidFixturePath, 'utf8')).trim().split(/\r?\n/);
  assert.ok(invalidLines.length >= 6);
  for (const line of invalidLines) {
    const res = validateEvent(JSON.parse(line));
    assert.equal(res.ok, false, `Expected invalid line to fail: ${line}`);
    assert.ok(res.errors.length > 0);
  }

  // Additional field-level rules
  const base = JSON.parse(validLines[0]);
  assert.equal(validateEvent({ ...base, title: 'x'.repeat(121) }).ok, false);
  assert.equal(validateEvent({ ...base, summary: 'x'.repeat(301) }).ok, false);
  assert.equal(validateEvent({ ...base, risk: 'extreme' }).ok, false);
  assert.equal(validateEvent({ ...base, phase: 'unknown' }).ok, false);
  assert.equal(validateEvent({ ...base, attempt: 0 }).ok, false);
  assert.equal(validateEvent({ ...base, tokens: { input: -1, output: 1 } }).ok, false);
  assert.equal(validateEvent({ ...base, quota: { row: 'codex', h5: '10', weekly: 20 } }).ok, false);
  assert.equal(validateEvent({ ...base, approval: { by: 'other', scope_sha256: 'abc', note: 'ok' } }).ok, false);
  assert.equal(validateEvent({ ...base, approval: { by: 'owner', scope_sha256: 'abc', note: 'ok' } }).ok, true);
});

test('readEvents and foldTasks fold fixtures/contract/valid.jsonl cleanly', async () => {
  const { events, invalid } = await readEvents(validFixturePath);
  assert.equal(invalid, 0);
  assert.equal(events.length, 4);

  const tasks = foldTasks(events);
  assert.equal(tasks.length, 2);

  const first = tasks.find((t) => t.task_id === 'T-20261214-030000-ab12');
  assert.ok(first);
  assert.equal(first.state, 'completed');
  assert.equal(first.source, 'dispatch');
  assert.equal(first.lane, 'agy/gemini-4-neon-medium');
  assert.equal(first.first_ts, '2026-12-14T03:00:00Z');
  assert.equal(first.last_ts, '2026-12-14T03:05:04Z');
  assert.equal(first.history.length, 3);
  assert.deepEqual(first.violations, []);

  const second = tasks.find((t) => t.task_id === 'T-20261214-031000-cd34');
  assert.ok(second);
  assert.equal(second.state, 'input_required');
  assert.equal(second.parent_id, 'T-20261214-030959-ef56');
  assert.equal(second.run_id, '01a27288-7447-7a22-beec-5d2a61dc4c7e');
  assert.equal(second.needs, 'Birlestirme onayi');
  assert.deepEqual(second.violations, []);
});

test('foldTasks records a violation on terminal-then-more without changing state and readEvents dedupes by event_id', async (t) => {
  const dir = await tempRoot(t);
  const ledgerFile = join(dir, 'events.jsonl');
  const taskId = 'T-20261214-040000-aa11';

  const e1 = { schema: 'team-event/1', event_id: 'ev-1', ts: '2026-12-14T04:00:00Z', task_id: taskId, source: 'zeroshot', state: 'submitted', phase: 'queued', title: 'Test' };
  const e2 = { schema: 'team-event/1', event_id: 'ev-2', ts: '2026-12-14T04:00:01Z', task_id: taskId, source: 'zeroshot', state: 'working', title: 'Test' };
  const e3 = { schema: 'team-event/1', event_id: 'ev-3', ts: '2026-12-14T04:00:05Z', task_id: taskId, source: 'zeroshot', state: 'completed', title: 'Test' };
  const e4 = { schema: 'team-event/1', event_id: 'ev-4', ts: '2026-12-14T04:00:06Z', task_id: taskId, source: 'zeroshot', state: 'working', title: 'Test after terminal' };
  // Duplicate ev-2 with altered title should be ignored (keep first)
  const e2Dup = { ...e2, title: 'Duplicate should be ignored' };

  const raw = [
    JSON.stringify(e1),
    '',
    'not-json-at-all',
    JSON.stringify(e2),
    JSON.stringify(e2Dup),
    JSON.stringify(e3),
    JSON.stringify(e4),
  ].join('\n') + '\n';
  await writeFile(ledgerFile, raw, 'utf8');

  const { events, invalid } = await readEvents(ledgerFile);
  assert.equal(invalid, 1);
  assert.equal(events.length, 4);
  assert.equal(events[1].title, 'Test');

  const tasks = foldTasks(events);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].state, 'completed');
  assert.equal(tasks[0].history.length, 3);
  assert.equal(tasks[0].violations.length, 1);
  assert.match(tasks[0].violations[0], /Terminal state "completed"/);
});

test('appendEvent handles concurrent writes, removes stale lock, and never throws on unwritable path', async (t) => {
  const dir = await tempRoot(t);
  const ledgerFile = join(dir, 'nested', 'events.jsonl');
  const taskId = newTaskId(now);

  // Two concurrent appendEvent calls both land cleanly
  const [r1, r2] = await Promise.all([
    appendEvent({ task_id: taskId, source: 'manual', state: 'submitted', title: 'Concurrent 1' }, { path: ledgerFile, now }),
    appendEvent({ task_id: taskId, source: 'manual', state: 'working', title: 'Concurrent 2' }, { path: ledgerFile, now }),
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);

  const { events, invalid } = await readEvents(ledgerFile);
  assert.equal(invalid, 0);
  assert.equal(events.length, 2);

  // Verify no BOM and newline terminated
  const buf = await readFile(ledgerFile);
  assert.notEqual(buf[0], 0xef);
  assert.equal(buf[buf.length - 1], 0x0a);

  // Stale lock (>30s old) is removed and append succeeds
  const lockPath = `${ledgerFile}.lock`;
  await writeFile(lockPath, 'stale', 'utf8');
  const staleTime = new Date(Date.now() - 60_000);
  await utimes(lockPath, staleTime, staleTime);
  const r3 = await appendEvent({ task_id: taskId, source: 'manual', state: 'completed', title: 'After stale lock' }, { path: ledgerFile, now });
  assert.equal(r3.ok, true);
  await assert.rejects(() => stat(lockPath), { code: 'ENOENT' });

  // Unwritable path (parent path is an existing regular file) returns ok:false without throwing
  const blocker = join(dir, 'file-blocker');
  await writeFile(blocker, 'block', 'utf8');
  const badPath = join(blocker, 'sub', 'events.jsonl');
  const r4 = await appendEvent({ task_id: taskId, source: 'manual', state: 'submitted', title: 'Unwritable' }, { path: badPath, now });
  assert.equal(r4.ok, false);
  assert.equal(typeof r4.warning, 'string');
  assert.ok(r4.warning.length > 0);
});

test('runTask integration writes submitted/working/completed to temp TEAM_LEDGER and stores teamTaskId in decision.json', async (t) => {
  const dir = await tempRoot(t);
  const runsRoot = join(dir, 'runs');
  const ledgerFile = join(dir, 'team-ledger.jsonl');
  const env = zeroshotEnv(config, { TEAM_LEDGER: ledgerFile });
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    setImmediate(() => {
      child.stdout.end([
        JSON.stringify({ runId: 'run-ledger-1', status: { activeExecutions: [{ node: 'worker', execution: 'e1' }] } }),
        JSON.stringify({ runId: 'run-ledger-1', terminalResult: { status: 'succeeded', tokenUsage: { inputTokens: 1200, outputTokens: 300 } } }),
      ].join('\n'));
      child.stderr.end();
      child.emit('close', 0, null);
    });
    return child;
  };

  const result = await runTask(
    config,
    task,
    runOptions({}),
    { env, quota, now, clock: () => now, redact: (text) => text },
    selection,
    { capture: async () => graph, spawn, runsRoot, resolvePlan: fixturePlan },
  );

  assert.equal(result.exitCode, 0);
  const decisionPath = resolve(join(result.runDir, 'decision.json'));
  const decision = JSON.parse(await readFile(decisionPath, 'utf8'));
  assert.match(decision.teamTaskId, /^T-\d{8}-\d{6}-[0-9a-f]{4}$/);

  const { events, invalid } = await readEvents(ledgerFile);
  assert.equal(invalid, 0);
  assert.deepEqual(events.map((e) => e.state), ['submitted', 'working', 'completed']);
  assert.equal(events[0].phase, 'queued');
  assert.equal(events[0].task_id, decision.teamTaskId);
  assert.equal(events[0].source, 'zeroshot');
  assert.equal(events[0].lane, selection.worker.id);
  assert.equal(events[0].result_ref, decisionPath);
  assert.deepEqual(events[0].quota, { row: selection.worker.quotaRow, h5: quota[selection.worker.quotaRow].h5, weekly: quota[selection.worker.quotaRow].weekly });
  assert.equal(events[1].run_id, 'run-ledger-1');
  assert.deepEqual(events[2].tokens, { input: 1200, output: 300 });

  const folded = foldTasks(events);
  assert.equal(folded.length, 1);
  assert.equal(folded[0].state, 'completed');
  assert.deepEqual(folded[0].violations, []);
});

test('runBatch writes parent batch task and propagates TEAM_PARENT_ID to children without leaking process.env', async (t) => {
  const dir = await tempRoot(t);
  const runsRoot = join(dir, 'runs');
  const ledgerFile = join(dir, 'batch-ledger.jsonl');
  const beforeParent = process.env.TEAM_PARENT_ID;
  const routing = {
    env: { TEAM_LEDGER: ledgerFile },
    quota,
    now,
    clock: () => now,
    policy: config.workerPolicy,
    redact: (text) => text,
  };
  const seenParentIds = [];
  const submit = async (_cfg, entry, _opts, snap) => {
    seenParentIds.push(snap.env?.TEAM_PARENT_ID);
    await appendEvent({
      task_id: newTaskId(now),
      parent_id: snap.env?.TEAM_PARENT_ID,
      source: 'zeroshot',
      state: 'submitted',
      phase: 'queued',
      title: entry.title,
    }, { env: snap.env, now });
    return { exitCode: 0, runId: `child-${entry.title}` };
  };

  const res = await runBatch({ ...config, controller: 'detached' }, [
    { ...task, title: 'Child 1' },
    { ...task, title: 'Child 2' },
  ], routing, { runsRoot, submit });

  assert.equal(res.exitCode, 0);
  assert.equal(process.env.TEAM_PARENT_ID, beforeParent);
  assert.equal(routing.env.TEAM_PARENT_ID, undefined);
  assert.equal(seenParentIds.length, 2);
  assert.equal(seenParentIds[0], seenParentIds[1]);
  assert.match(seenParentIds[0], /^T-\d{8}-\d{6}-[0-9a-f]{4}$/);

  const { events, invalid } = await readEvents(ledgerFile);
  assert.equal(invalid, 0);
  const batchEvents = events.filter((e) => e.source === 'batch');
  assert.deepEqual(batchEvents.map((e) => e.state), ['submitted', 'working', 'completed']);
  assert.equal(batchEvents[0].task_id, seenParentIds[0]);
});

test('runAcceptance writes accept lifecycle events (submitted, working, completed/failed) to temp TEAM_LEDGER', async (t) => {
  const dir = await tempRoot(t);
  const runsRoot = join(dir, 'runs');
  const tempBaseDir = join(dir, 'tmp');
  const ledgerFile = join(dir, 'accept-ledger.jsonl');
  const env = zeroshotEnv(config, { TEAM_LEDGER: ledgerFile });
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));

  const res = await runAcceptance(config, { dryRun: false }, {
    env,
    runsRoot,
    tempBaseDir,
    clock: () => now,
    route: async () => ({ env, quota, now, clock: () => now, redact: (x) => x }),
    refresh: async () => {},
    select: () => selection,
    validate: async () => {},
    submit: async () => ({ exitCode: 1, runId: 'acc-fail-1', terminalResult: { status: 'failed', reason: 'mock_fail' } }),
    runVisibleTests: async () => ({ exitCode: 1, timedOut: false, ok: false, output: '' }),
    hiddenCheck: async () => ({ ok: false, failures: ['mock'] }),
  });

  assert.equal(res.exitCode, 1);
  const { events, invalid } = await readEvents(ledgerFile);
  assert.equal(invalid, 0);
  const acceptEvents = events.filter((e) => e.source === 'accept');
  assert.deepEqual(acceptEvents.map((e) => e.state), ['submitted', 'working', 'failed']);
  assert.equal(acceptEvents[2].run_id, 'acc-fail-1');
});

test('bin/team.mjs status --json, --md, default output and unknown command exit 2', async (t) => {
  const dir = await tempRoot(t);
  const mdFile = join(dir, 'status.md');

  // --json on fixture ledger
  const jsonRun = spawnSync(process.execPath, [teamBinPath, 'status', '--ledger', validFixturePath, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, TEAM_LEDGER: validFixturePath },
  });
  assert.equal(jsonRun.status, 0, jsonRun.stderr);
  const parsed = JSON.parse(jsonRun.stdout);
  assert.equal(parsed.invalid, 0);
  assert.deepEqual(parsed.violations, []);
  assert.equal(parsed.tasks.length, 2);

  // --md on fixture ledger with --since covering fixture timestamps
  const mdRun = spawnSync(process.execPath, [
    teamBinPath, 'status', '--ledger', validFixturePath, '--md', mdFile, '--since', '2026-12-14T00:00:00Z',
  ], {
    encoding: 'utf8',
    env: { ...process.env, TEAM_LEDGER: validFixturePath },
  });
  assert.equal(mdRun.status, 0, mdRun.stderr);
  const mdText = await readFile(mdFile, 'utf8');
  assert.match(mdText, /# Takım Durumu/);
  assert.match(mdText, /Onay Bekleyenler \(1\)/);
  assert.match(mdText, /Birlestirme onayi/);
  assert.match(mdText, /Son Biten \/ Başarısız/);
  assert.match(mdText, /T-20261214-030000-ab12/);

  // Unknown command -> usage, exit 2
  const badRun = spawnSync(process.execPath, [teamBinPath, 'bogus'], {
    encoding: 'utf8',
    env: { ...process.env, TEAM_LEDGER: 'off' },
  });
  assert.equal(badRun.status, 2);
  assert.match(badRun.stderr, /Kullanım:/);

  // Filter by --state and --source
  const filteredRun = spawnSync(process.execPath, [
    teamBinPath, 'status', '--ledger', validFixturePath, '--state', 'input_required', '--source', 'zeroshot', '--json',
  ], {
    encoding: 'utf8',
    env: { ...process.env, TEAM_LEDGER: validFixturePath },
  });
  assert.equal(filteredRun.status, 0, filteredRun.stderr);
  const filtered = JSON.parse(filteredRun.stdout);
  assert.equal(filtered.tasks.length, 1);
  assert.equal(filtered.tasks[0].task_id, 'T-20261214-031000-cd34');
});

test('runTask detached writes only submitted/working, failed writes summary=reason, and dry-run writes nothing', async (t) => {
  const dir = await tempRoot(t);
  const runsRoot = join(dir, 'runs');
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));

  // Dry-run writes nothing
  const dryLedger = join(dir, 'dry.jsonl');
  const dryRes = await runTask(
    config,
    task,
    runOptions({ 'dry-run': true }),
    { env: zeroshotEnv(config, { TEAM_LEDGER: dryLedger }), quota, now, clock: () => now, redact: (x) => x },
    selection,
    { capture: async () => graph, runsRoot, resolvePlan: fixturePlan },
  );
  assert.equal(dryRes.exitCode, 0);
  const dryRead = await readEvents(dryLedger);
  assert.equal(dryRead.events.length, 0);

  // Detached writes only submitted/working
  const detachLedger = join(dir, 'detach.jsonl');
  const detachSpawn = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    setImmediate(() => {
      child.stdout.end(JSON.stringify({ runId: 'run-detach-1' }));
      child.stderr.end();
      child.emit('close', 0, null);
    });
    return child;
  };
  const detachRes = await runTask(
    config,
    task,
    runOptions({ worktree: true, detach: true }),
    { env: zeroshotEnv(config, { TEAM_LEDGER: detachLedger }), quota, now, clock: () => now, redact: (x) => x },
    selection,
    { capture: async (prog) => (prog === 'git' ? '' : graph), spawn: detachSpawn, runsRoot, resolvePlan: fixturePlan },
  );
  assert.equal(detachRes.exitCode, 0);
  const detachEvents = (await readEvents(detachLedger)).events;
  assert.deepEqual(detachEvents.map((e) => e.state), ['submitted', 'working']);
  assert.equal(detachEvents[1].run_id, 'run-detach-1');

  // Failed foreground run writes submitted/working/failed with summary=reason
  const failLedger = join(dir, 'fail.jsonl');
  const failSpawn = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    setImmediate(() => {
      child.stdout.end([
        JSON.stringify({ runId: 'run-fail-1' }),
        JSON.stringify({ runId: 'run-fail-1', terminalResult: { status: 'failed', reason: 'review_failed' } }),
      ].join('\n'));
      child.stderr.end();
      child.emit('close', 1, null);
    });
    return child;
  };
  const failRes = await runTask(
    config,
    task,
    runOptions({}),
    { env: zeroshotEnv(config, { TEAM_LEDGER: failLedger }), quota, now, clock: () => now, redact: (x) => x },
    selection,
    { capture: async () => graph, spawn: failSpawn, runsRoot, resolvePlan: fixturePlan },
  );
  assert.equal(failRes.exitCode, 1);
  const failEvents = (await readEvents(failLedger)).events;
  assert.deepEqual(failEvents.map((e) => e.state), ['submitted', 'working', 'failed']);
  assert.equal(failEvents[2].summary, 'review_failed');
});

test('appendEvent returns { ok: false, warning } when stale lock cannot be removed before deadline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zs-ledger-stale-'));
  try {
    const targetPath = join(dir, 'events.jsonl');
    const fakeFs = {
      mkdir: async () => {},
      open: async () => {
        const err = new Error('EEXIST');
        err.code = 'EEXIST';
        throw err;
      },
      stat: async () => ({ mtimeMs: 0 }),
      unlink: async () => {
        throw new Error('EPERM: cannot unlink');
      },
      appendFile: async () => {},
    };
    const res = await appendEvent(
      { task_id: 'T-20261214-030000-0001', source: 'zeroshot', state: 'submitted', title: 't', project: 'p', cwd: dir },
      { path: targetPath, fs: fakeFs, lockTimeoutMs: 50 },
    );
    assert.equal(res.ok, false);
    assert.match(res.warning, /Timed out/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
