import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { defaultConfig, readConfig, stuckDetectorMode, zeroshotEnv } from '../lib/config.mjs';
import { foldTasks, readEvents } from '../lib/ledger.mjs';
import { parseQuota } from '../lib/quota.mjs';
import { rankLanes, selectLanes } from '../lib/route.mjs';
import { runOptions, runTask } from '../lib/run.mjs';
import {
  classifyDiagnostic, evaluateStuck, fingerprint, normalizeDiagnostic, parseLogDiagnostics,
} from '../lib/stuck.mjs';

const config = await readConfig(defaultConfig);
const graph = await readFile(new URL('../fixtures/software-change.none.graph.json', import.meta.url), 'utf8');
const quota = parseQuota([
  'codex: 5h=3% | weekly=51% | reset=00:14 | status=OK | wreset=2026-12-19 19:47',
  'antigravity: 5h=20% | weekly=62% | reset=09:21 | status=OK | wreset=2026-12-19 18:00',
].join('\n'));
const now = new Date('2026-12-15T09:00:00.000Z');
const task = { title: 'Stuck observe test', input: 'fixtures/input.json', cwd: '.' };
const fixturePlan = async () => ({ command: 'npm test', source: 'package.json' });

function makeLogLine(cursorIdx, record, runId = 'run-stuck-1') {
  return JSON.stringify({
    subscriptionId: 'v2-logs-1',
    runId,
    partId: 'part-1',
    cursor: `${runId}@v2:${cursorIdx}`,
    timestamp: 1797321807789 + cursorIdx * 1000,
    execution: `nv2-${cursorIdx.toString(16)}`,
    record,
  });
}

function makeDiagnosticLine(cursorIdx, message, runId = 'run-stuck-1') {
  return makeLogLine(cursorIdx, {
    level: 'debug',
    target: 'agent',
    message: JSON.stringify({ diagnostic: { message } }),
  }, runId);
}

function fakeSpawn(events, code = 1) {
  return () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    setImmediate(() => {
      child.stdout.end(events.map((e) => JSON.stringify(e)).join('\n'));
      child.stderr.end();
      child.emit('close', code, null);
    });
    return child;
  };
}

async function tempRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'zs-kit-stuck-test-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

test('T43-like log with 8 identical policy diagnostics triggers policy_conflict at turn 2 with wastedTurns 6', () => {
  const t43Msg = '[tests] mevcut test satırları değişti veya silindi: test/launch.test.mjs, test/morning.test.mjs, test/routing.test.mjs. Mevcut testleri değiştirme/silme; yalnız yeni test ekle.';
  const lines = [];
  for (let i = 1; i <= 8; i++) {
    lines.push(makeLogLine(i * 10, {
      level: 'info',
      target: 'agent',
      message: JSON.stringify({ response: { reviewContext: `turn ${i}` } }),
    }, 'run-t43'));
    lines.push(makeDiagnosticLine(i * 10 + 1, t43Msg, 'run-t43'));
  }
  lines.push(makeLogLine(999, {
    level: 'error',
    target: 'engine',
    message: 'Run failed: change_attempts_exhausted',
  }, 'run-t43'));

  const diagnostics = parseLogDiagnostics(lines.join('\n'));
  assert.equal(diagnostics.length, 8);
  assert.equal(diagnostics[0].turn, 1);
  assert.equal(diagnostics[0].cursor, 'run-t43@v2:11');
  assert.equal(diagnostics[7].turn, 8);

  const trigger = evaluateStuck(diagnostics, { risk: 'critical' });
  assert.deepEqual(trigger, {
    class: 'policy_conflict',
    turn: 2,
    fingerprint: fingerprint(t43Msg),
    action: 'stop_and_notify_lead',
    wouldStop: true,
    wastedTurns: 6,
  });
});

test('normalizeDiagnostic produces identical fingerprints across varying durations, numbers, timestamps, PIDs and temp/worktree paths', () => {
  const a = '[tests] 2026-12-15T10:01:02.123Z pid=4120 FAIL D:\\devhome\\zeroshot\\state-worktrees\\01a2791c\\test\\launch.test.mjs:18:5 expected 12 to equal 15 (250.4ms)';
  const b = '[tests] 2026-12-15T10:05:45.987Z PID: 9981 FAIL C:\\Users\\ahmet\\AppData\\Local\\Temp\\wt-999\\test\\launch.test.mjs:44:9 expected 12 to equal 15 (1042.8ms)';
  const c = '[tests] 2026-12-15 11:00:00Z pid 101 FAIL /tmp/zs-run-abc/test/launch.test.mjs:100:2 expected 12 to equal 15 (1.2s)';

  const normA = normalizeDiagnostic(a);
  assert.ok(normA.includes('[tests]'));
  assert.ok(normA.includes('test/launch.test.mjs'));
  assert.equal(normA, normalizeDiagnostic(b));
  assert.equal(normA, normalizeDiagnostic(c));
  assert.equal(fingerprint(a), fingerprint(b));
  assert.equal(fingerprint(a), fingerprint(c));
  assert.match(fingerprint(a), /^[0-9a-f]{16}$/);

  const differentValue = '[tests] 2026-12-15T10:05:45.987Z PID: 9981 FAIL C:\\Users\\ahmet\\AppData\\Local\\Temp\\wt-999\\test\\launch.test.mjs:44:9 expected 99 to equal 15 (1042.8ms)';
  assert.notEqual(fingerprint(a), fingerprint(differentValue));

  const differentFile = '[tests] FAIL test/morning.test.mjs expected 12 to equal 15 (250.4ms)';
  assert.notEqual(fingerprint(a), fingerprint(differentFile));
});

test('classifyDiagnostic identifies all known policy rules and falls back to error', () => {
  assert.equal(classifyDiagnostic('[tests] mevcut test satırları değişti veya silindi: test/a.test.mjs'), 'policy');
  assert.equal(classifyDiagnostic('[tests] test giriş noktası değişti'), 'policy');
  assert.equal(classifyDiagnostic('kaynak depo kirlendi: lib/run.mjs'), 'policy');
  assert.equal(classifyDiagnostic('[tests] no test command configured'), 'policy');
  assert.equal(classifyDiagnostic('[tests] AssertionError: expected 1 to equal 2'), 'error');
});

test('error class repeated 3 turns triggers stalled_same_error for normal/critical and null for small', () => {
  const errLines = [
    makeDiagnosticLine(1, '[tests] FAIL test/foo.test.mjs:10:2 AssertionError: expected 1 (12.3ms)'),
    makeDiagnosticLine(2, '[tests] FAIL test/foo.test.mjs:11:4 AssertionError: expected 1 (45.6ms)'),
    makeDiagnosticLine(3, '[tests] FAIL test/foo.test.mjs:12:6 AssertionError: expected 1 (78.9ms)'),
    makeDiagnosticLine(4, '[tests] FAIL test/foo.test.mjs:13:8 AssertionError: expected 1 (99.1ms)'),
  ];
  const diagnostics = parseLogDiagnostics(errLines.join('\n'));

  const normalTrigger = evaluateStuck(diagnostics, { risk: 'normal' });
  assert.deepEqual(normalTrigger, {
    class: 'stalled_same_error',
    turn: 3,
    fingerprint: fingerprint(diagnostics[0].text),
    action: 'escalate_once',
    wouldStop: true,
    wastedTurns: 1,
  });

  const criticalTrigger = evaluateStuck(diagnostics, { risk: 'critical' });
  assert.equal(criticalTrigger.class, 'stalled_same_error');
  assert.equal(criticalTrigger.action, 'stop_and_notify_lead');
  assert.equal(criticalTrigger.turn, 3);
  assert.equal(criticalTrigger.wastedTurns, 1);

  assert.equal(evaluateStuck(diagnostics, { risk: 'small' }), null);

  // Trigger requires at least 1 turn remaining under limit (turn < limit).
  const latePolicy = [
    { turn: 1, cursor: 'c1', text: '[tests] TypeError: first' },
    { turn: 2, cursor: 'c2', text: '[tests] test giriş noktası değişti' },
    { turn: 3, cursor: 'c3', text: '[tests] test giriş noktası değişti' },
  ];
  assert.equal(evaluateStuck(latePolicy, { risk: 'small' }), null);
  assert.equal(evaluateStuck(latePolicy, { risk: 'normal' }).class, 'policy_conflict');
});

test('progressing run with changing diagnostics each turn returns null', () => {
  const lines = [
    makeDiagnosticLine(1, '[tests] FAIL test/a.test.mjs TypeError: cannot read x'),
    makeDiagnosticLine(2, '[tests] FAIL test/b.test.mjs ReferenceError: y is not defined'),
    makeDiagnosticLine(3, '[tests] FAIL test/c.test.mjs AssertionError: mismatch'),
    makeDiagnosticLine(4, '[tests] FAIL test/d.test.mjs SyntaxError: unexpected token'),
  ];
  const diagnostics = parseLogDiagnostics(lines.join('\n'));
  assert.equal(diagnostics.length, 4);
  assert.equal(evaluateStuck(diagnostics, { risk: 'critical' }), null);
});

test('broken and truncated NDJSON lines are skipped without throwing', () => {
  const broken = [
    'not json at all',
    '{"subscriptionId":"v2-logs-1","record":{"message":"{truncated',
    '{"record":{"message":"not json"}}',
    '{"record":{"message":"{\\"other\\":1}"}}',
    makeDiagnosticLine(1, '[tests] test giriş noktası değişti'),
    '{"cursor":"truncated-line',
    makeDiagnosticLine(2, '[tests] test giriş noktası değişti'),
    '',
  ].join('\n');

  const diagnostics = parseLogDiagnostics(broken);
  assert.equal(diagnostics.length, 2);
  const trigger = evaluateStuck(diagnostics, { risk: 'normal' });
  assert.equal(trigger.class, 'policy_conflict');
  assert.equal(trigger.turn, 2);
  assert.equal(trigger.wastedTurns, 0);
});

test('config and CLI options validate stuckDetector values', async (t) => {
  const dir = await tempRoot(t);
  assert.equal(config.stuckDetector, 'observe');
  assert.equal(stuckDetectorMode(config), 'observe');
  assert.equal(stuckDetectorMode({}), 'off');
  assert.equal(stuckDetectorMode(config, 'observe'), 'observe');
  assert.throws(() => stuckDetectorMode(config, 'active'), /off veya observe/);
  assert.throws(() => runOptions({ 'stuck-detector': 'active' }), /--stuck-detector off veya observe/);
  assert.equal(runOptions({ 'stuck-detector': 'observe' }).stuckDetector, 'observe');

  const raw = JSON.parse(await readFile(defaultConfig, 'utf8'));
  const badPath = join(dir, 'bad-config.json');
  await writeFile(badPath, JSON.stringify({ ...raw, stuckDetector: 'active' }), 'utf8');
  await assert.rejects(() => readConfig(badPath), /Config stuckDetector alanı off veya observe olmalı/);
});

test('runTask in observe mode writes stuck-state.json, decision.json.stuck and one ledger event; errors do not alter exit code', async (t) => {
  const dir = await tempRoot(t);
  const runsRoot = join(dir, 'runs');
  const ledgerFile = join(dir, 'stuck-ledger.jsonl');
  const env = zeroshotEnv(config, { TEAM_LEDGER: ledgerFile });
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
  const routing = { env, quota, now, clock: () => now, redact: (text) => text };

  const t43Msg = '[tests] mevcut test satırları değişti veya silindi: test/launch.test.mjs';
  const ndjson = [
    makeDiagnosticLine(1, t43Msg, 'run-obs-1'),
    makeDiagnosticLine(2, t43Msg, 'run-obs-1'),
    makeDiagnosticLine(3, t43Msg, 'run-obs-1'),
  ].join('\n');

  let logCalls = 0;
  const result = await runTask(
    config,
    { ...task, risk: 'critical' },
    runOptions({ 'stuck-detector': 'observe' }),
    routing,
    selection,
    {
      capture: async () => graph,
      spawn: fakeSpawn([
        { runId: 'run-obs-1' },
        { runId: 'run-obs-1', terminalResult: { status: 'failed', reason: 'change_attempts_exhausted' } },
      ], 1),
      runsRoot,
      resolvePlan: fixturePlan,
      readRunLogs: async (runId) => {
        logCalls += 1;
        assert.equal(runId, 'run-obs-1');
        return ndjson;
      },
    },
  );

  assert.equal(result.exitCode, 1);
  assert.equal(logCalls, 1);

  const stuckState = JSON.parse(await readFile(join(result.runDir, 'stuck-state.json'), 'utf8'));
  assert.equal(stuckState.mode, 'observe');
  assert.equal(stuckState.risk, 'critical');
  assert.equal(stuckState.diagnostics.length, 3);
  assert.equal(stuckState.diagnostics[0].cls, 'policy');
  assert.equal(stuckState.trigger.class, 'policy_conflict');
  assert.equal(stuckState.trigger.turn, 2);
  assert.equal(stuckState.trigger.wastedTurns, 1);

  const decision = JSON.parse(await readFile(join(result.runDir, 'decision.json'), 'utf8'));
  assert.deepEqual(decision.stuck, stuckState.trigger);

  const { events, invalid } = await readEvents(ledgerFile);
  assert.equal(invalid, 0);
  const stuckEvents = events.filter((e) => e.phase === 'stuck_observed');
  assert.equal(stuckEvents.length, 1);
  assert.equal(stuckEvents[0].run_id, 'run-obs-1');
  assert.match(stuckEvents[0].summary, /takılma gözlendi: policy_conflict, tur 2/);

  const folded = foldTasks(events);
  assert.equal(folded.length, 1);
  assert.deepEqual(folded[0].violations, []);

  // When readRunLogs throws, exitCode is unchanged and decision.json.stuck.error is recorded.
  const errLedger = join(dir, 'stuck-err-ledger.jsonl');
  const errResult = await runTask(
    config,
    { ...task, risk: 'normal' },
    runOptions({ 'stuck-detector': 'observe' }),
    { ...routing, env: zeroshotEnv(config, { TEAM_LEDGER: errLedger }) },
    selection,
    {
      capture: async () => graph,
      spawn: fakeSpawn([
        { runId: 'run-obs-err' },
        { runId: 'run-obs-err', terminalResult: { status: 'succeeded' } },
      ], 0),
      runsRoot,
      resolvePlan: fixturePlan,
      readRunLogs: async () => {
        throw new Error('logs unavailable');
      },
    },
  );

  assert.equal(errResult.exitCode, 0);
  const errDecision = JSON.parse(await readFile(join(errResult.runDir, 'decision.json'), 'utf8'));
  assert.deepEqual(errDecision.stuck, { error: 'logs unavailable' });
  const errEvents = (await readEvents(errLedger)).events;
  assert.equal(errEvents.filter((e) => e.phase === 'stuck_observed').length, 0);

  // When config.stuckDetector is 'observe' and nothing triggers, default readRunLogs calls `zeroshot logs <runId>`
  // and decision.json.stuck is null with no extra ledger event.
  const quietLedger = join(dir, 'stuck-quiet-ledger.jsonl');
  const capturedLogCalls = [];
  const quietResult = await runTask(
    { ...config, stuckDetector: 'observe' },
    { ...task, risk: 'normal' },
    runOptions({}),
    { ...routing, env: zeroshotEnv(config, { TEAM_LEDGER: quietLedger }) },
    selection,
    {
      capture: async (_program, args) => {
        if (args[0] === 'logs') {
          capturedLogCalls.push(args);
          return makeDiagnosticLine(1, '[tests] FAIL test/a.test.mjs first', 'run-obs-quiet');
        }
        return graph;
      },
      spawn: fakeSpawn([
        { runId: 'run-obs-quiet' },
        { runId: 'run-obs-quiet', terminalResult: { status: 'succeeded' } },
      ], 0),
      runsRoot,
      resolvePlan: fixturePlan,
    },
  );
  assert.equal(quietResult.exitCode, 0);
  assert.deepEqual(capturedLogCalls, [['logs', 'run-obs-quiet']]);
  const quietDecision = JSON.parse(await readFile(join(quietResult.runDir, 'decision.json'), 'utf8'));
  assert.equal(quietDecision.stuck, null);
  const quietState = JSON.parse(await readFile(join(quietResult.runDir, 'stuck-state.json'), 'utf8'));
  assert.equal(quietState.trigger, null);
  assert.equal(quietState.diagnostics.length, 1);
  const quietEvents = (await readEvents(quietLedger)).events;
  assert.equal(quietEvents.filter((e) => e.phase === 'stuck_observed').length, 0);
});

test('runTask in off mode never calls readRunLogs and writes no stuck artifacts or ledger events', async (t) => {
  const dir = await tempRoot(t);
  const runsRoot = join(dir, 'runs');
  const ledgerFile = join(dir, 'off-ledger.jsonl');
  const env = zeroshotEnv(config, { TEAM_LEDGER: ledgerFile });
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
  const routing = { env, quota, now, clock: () => now, redact: (text) => text };

  let logCalls = 0;
  const result = await runTask(
    { ...config, stuckDetector: 'off' },
    task,
    runOptions({}),
    routing,
    selection,
    {
      capture: async () => graph,
      spawn: fakeSpawn([
        { runId: 'run-off-1' },
        { runId: 'run-off-1', terminalResult: { status: 'failed', reason: 'review_failed' } },
      ], 1),
      runsRoot,
      resolvePlan: fixturePlan,
      readRunLogs: async () => {
        logCalls += 1;
        return '';
      },
    },
  );

  assert.equal(result.exitCode, 1);
  assert.equal(logCalls, 0);
  await assert.rejects(() => access(join(result.runDir, 'stuck-state.json')), { code: 'ENOENT' });
  const decision = JSON.parse(await readFile(join(result.runDir, 'decision.json'), 'utf8'));
  assert.equal(Object.hasOwn(decision, 'stuck'), false);

  const { events, invalid } = await readEvents(ledgerFile);
  assert.equal(invalid, 0);
  assert.deepEqual(events.map((e) => e.state), ['submitted', 'working', 'failed']);
});

test('normalizeDiagnostic preserves small assertion values so changing expected/actual produces different fingerprints', () => {
  assert.notEqual(fingerprint('expected 3 got 4'), fingerprint('expected 3 got 5'));
  assert.ok(normalizeDiagnostic('expected 3 got 4').includes('expected 3 got 4'));
  assert.ok(normalizeDiagnostic('expected 3 got 5').includes('expected 3 got 5'));
});

test('normalizeDiagnostic preserves failing test counts so progress produces different fingerprints', () => {
  assert.notEqual(fingerprint('5 tests failed'), fingerprint('2 tests failed'));
  assert.ok(normalizeDiagnostic('5 tests failed').includes('5 tests failed'));
  assert.ok(normalizeDiagnostic('2 tests failed').includes('2 tests failed'));
});

test('normalizeDiagnostic keeps same fingerprint across varying timestamps, durations, pids, temp paths and line:col', () => {
  const first = '[tests] 2026-12-16T08:00:01.000Z pid=1111 FAIL C:\\Users\\ahmet\\AppData\\Local\\Temp\\run-1\\test\\stuck.test.mjs:12:4 AssertionError: expected 3 got 4 (12ms)';
  const second = '[tests] 2026-12-16T09:15:30.500Z pid=9876 FAIL /tmp/zs-temp-xyz/test/stuck.test.mjs:88:19 AssertionError: expected 3 got 4 (340ms)';
  assert.equal(normalizeDiagnostic(first), normalizeDiagnostic(second));
  assert.equal(fingerprint(first), fingerprint(second));
});

test('normalizeDiagnostic strips 40-char hex ids and 9-digit numbers', () => {
  const shaA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
  const shaB = '9f8e7d6c5b4a39281706f5e4d3c2b1a098765432';
  const msgA = `[tests] commit ${shaA} failed with id 123456789 status 500`;
  const msgB = `[tests] commit ${shaB} failed with id 987654321 status 500`;

  const normA = normalizeDiagnostic(msgA);
  assert.equal(normA.includes(shaA), false);
  assert.equal(normA.includes('123456789'), false);
  assert.ok(normA.includes('500'));
  assert.equal(normA, normalizeDiagnostic(msgB));
  assert.equal(fingerprint(msgA), fingerprint(msgB));
});

test('evaluateStuck does not trigger stalled_same_error when assertion values change across 3 rounds, but still triggers on 3 identical rounds', () => {
  const progressing = [
    { turn: 1, cursor: 'c1', text: '[tests] FAIL test/a.test.mjs:10:2 expected 3 got 4 (12ms)' },
    { turn: 2, cursor: 'c2', text: '[tests] FAIL test/a.test.mjs:11:2 expected 3 got 5 (24ms)' },
    { turn: 3, cursor: 'c3', text: '[tests] FAIL test/a.test.mjs:12:2 expected 3 got 6 (36ms)' },
    { turn: 4, cursor: 'c4', text: '[tests] FAIL test/a.test.mjs:13:2 expected 3 got 7 (48ms)' },
  ];
  assert.equal(evaluateStuck(progressing, { risk: 'normal' }), null);
  assert.equal(evaluateStuck(progressing, { risk: 'critical' }), null);

  const stalled = [
    { turn: 1, cursor: 'c1', text: '[tests] FAIL test/a.test.mjs:10:2 expected 3 got 4 (12ms)' },
    { turn: 2, cursor: 'c2', text: '[tests] FAIL test/a.test.mjs:11:2 expected 3 got 4 (24ms)' },
    { turn: 3, cursor: 'c3', text: '[tests] FAIL test/a.test.mjs:12:2 expected 3 got 4 (36ms)' },
    { turn: 4, cursor: 'c4', text: '[tests] FAIL test/a.test.mjs:13:2 expected 3 got 4 (48ms)' },
  ];
  const trigger = evaluateStuck(stalled, { risk: 'normal' });
  assert.equal(trigger?.class, 'stalled_same_error');
  assert.equal(trigger?.turn, 3);
  assert.equal(trigger?.wastedTurns, 1);
});
