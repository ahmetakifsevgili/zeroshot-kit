import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { learningFromEscalation, listLearningCandidates, recordLearningCandidate } from '../lib/learn.mjs';
import { buildMorningReport, runMorning } from '../lib/morning.mjs';
import { runMorningCommand } from '../bin/team.mjs';
import { runWithEscalation } from '../lib/escalate.mjs';

const record = (codes = [1, 0]) => ({ attempts: codes.map((exitCode, index) => ({ risk: index ? 'normal' : 'small', workerLane: `lane-${index}`, runDir: `/run/${index}`, exitCode })), final: { exitCode: codes.at(-1), runDir: '/run/final' } });
const now = new Date('2026-12-15T08:00:00Z');

test('learning builder handles recovery, total failure and first try success', () => {
  assert.match(learningFromEscalation(record(), { title: 'T', project: 'D:/jobs/app' }).text, /lane-0 \(small\) başarısız, lane-1 \(normal\) geçti/);
  assert.equal(learningFromEscalation(record(), { title: 'T', project: 'D:/jobs/app' }).scope, 'app');
  assert.match(learningFromEscalation(record([1, 1]), { title: 'T' }).text, /2 denemede başarısız/);
  assert.equal(learningFromEscalation(record([0]), { title: 'T' }), null);
});

test('candidate recorder builds CLI args and handles off, timeout and failure', async () => {
  let called;
  const exec = async (...args) => { called = args; return ''; };
  assert.deepEqual(await recordLearningCandidate({ text: '  hello\nworld ', source: '/s', scope: 'p', session: 'id' }, { exec, env: {}, beyinPath: '/b' }), { recorded: true });
  assert.deepEqual(called[0], 'py');
  assert.deepEqual(called[1], ['-3', '-I', '/b', 'learn', '--candidate', 'hello world', '--source', '/s', '--scope', 'p', '--session', 'id']);
  assert.equal((await recordLearningCandidate({ text: 'x' }, { exec, env: { ZS_BRAIN: 'off' } })).recorded, false);
  assert.equal((await recordLearningCandidate({ text: 'x' }, { env: {}, timeoutMs: 5, exec: () => new Promise(() => {}) })).reason, 'zaman aşımı');
  assert.equal((await recordLearningCandidate({ text: 'x' }, { env: {}, exec: async () => { throw Error('nope'); } })).recorded, false);
});

test('candidate lister parses JSON and returns empty on failure', async () => {
  assert.deepEqual(await listLearningCandidates({ env: {}, exec: async () => '{"candidates":[{"text":"x"}]}' }), [{ text: 'x' }]);
  assert.deepEqual(await listLearningCandidates({ env: {}, exec: async () => { throw Error(); } }), []);
});

test('escalation records a candidate only for failures and recorder errors keep result', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'zs-learn-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function run(codes, recorder) {
    let index = 0; const selections = []; const logs = [];
    return runWithEscalation({ config: {}, task: { cwd: root, title: 'task', task_id: 'session' }, options: {}, routing: {}, escalation: true,
      selectFn: (_c, task) => { selections.push(task.risk); return { worker: { id: `w${selections.length}` } }; },
      refreshFn: async () => {}, log: (line) => logs.push(line), learningRecorder: recorder,
      runTaskFn: async (_c, task, _o, _r, selection) => ({ exitCode: codes[index], runDir: join(root, `run${index++}`), workerLane: selection.worker.id }),
    }).then((result) => ({ result, logs }));
  }
  const observed = [];
  const { result, logs } = await run([1, 0], async (value) => { observed.push(value); throw Error('offline'); });
  assert.equal(result.exitCode, 0);
  assert.ok(logs.includes('Öğrenme adayı kaydedilemedi: offline'));
  assert.equal(observed.length, 1);
  assert.equal(observed[0].source, '');
  assert.ok(observed[0].text.endsWith(`Kayıt: ${join(root, 'run0', 'escalation.json')}`));
  assert.equal(observed[0].session, 'session');
  let calls = 0;
  await run([0], async () => { calls++; return { recorded: true }; });
  assert.equal(calls, 0);
});

test('morning report lists candidates and phone-friendly bounded failures', async (t) => {
  const tasks = Array.from({ length: 10 }, (_, i) => ({ task_id: `id-${i}`, title: `Task ${i}`, state: 'failed', failureSummary: `a\n b ${i}` }));
  tasks.push({ task_id: 'child', parent_id: 'id-0', title: 'Child', state: 'failed', failureSummary: 'hidden' });
  const report = buildMorningReport({ now, sinceLabel: '24h', tasks, proposals: [], papercuts: [], lanes: [], quotaRequested: false, learningCandidates: [{ text: 'A candidate' }] });
  assert.match(report, /## Öğrenme adayları \(onayın bekleniyor\)\n- A candidate/);
  assert.doesNotMatch(report, /Child:|a\n b/);
  assert.match(report, /- \.\.\. ve 2 tane daha/);
  assert.match(report, /Task 1: a b 1/);
});

test('morning lister is injected, empty output is clear, and noBrain skips it', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'zs-morning-learn-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let calls = 0;
  const common = { ledger: null, vault: root, runs: root, out: join(root, 'out.md'), now, vaultReader: async () => ({ proposals: [], papercuts: [] }), historyReader: async () => [], learningCandidateLister: async () => { calls++; return []; } };
  const empty = await runMorning(common);
  assert.match(empty.report, /Onay bekleyen öğrenme adayı yok\./);
  await runMorning({ ...common, out: join(root, 'no-brain.md'), noBrain: true });
  assert.equal(calls, 1);
  assert.equal(await runMorningCommand(['--ledger', join(root, 'missing.jsonl'), '--vault', root, '--runs', root,
    '--out', join(root, 'cli-no-brain.md'), '--no-brain', '--now', now.toISOString()], () => {}), 0);
});

test('lists avenoxbeyin candidates from the candidate field', async () => {
  assert.deepEqual(await listLearningCandidates({ env: {}, exec: async () => '{"candidates":[{"id":"a","candidate":"real shape","status":"candidate"}]}' }), [{ text: 'real shape' }]);
});
