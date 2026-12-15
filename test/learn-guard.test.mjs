import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { recordLearningCandidate } from '../lib/learn.mjs';
import { runWithEscalation } from '../lib/escalate.mjs';

const noTestSignals = { env: {}, argv: ['node', 'bin/zs-run.mjs'] };

test('learning recorder refuses temp and zeroshot runtime record paths', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'zs-learn-guard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const recordPath of [
    join(root, 'escalation.json'),
    'D:\\devhome\\zeroshot\\state\\runs\\run-123\\runtime\\execution-1\\escalation.json',
  ]) {
    let calls = 0;
    const outcome = await recordLearningCandidate({ text: 'candidate', recordPath }, {
      ...noTestSignals, exec: async () => { calls++; },
    });
    assert.deepEqual(outcome, { recorded: false, reason: 'geçici klasör' });
    assert.equal(calls, 0);
  }
});

test('learning recorder refuses direct .test.mjs invocations', async () => {
  let calls = 0;
  const outcome = await recordLearningCandidate({ text: 'candidate', recordPath: 'D:\\notes\\escalation.json' }, {
    ...noTestSignals, argv: ['node', 'test/worker.test.mjs'], exec: async () => { calls++; },
  });
  assert.deepEqual(outcome, { recorded: false, reason: 'geçici klasör' });
  assert.equal(calls, 0);
});

test('learning recorder still records for a normal run and honors NODE_TEST_CONTEXT', async () => {
  let calls = 0;
  const exec = async () => { calls++; return ''; };
  const normal = await recordLearningCandidate({ text: 'candidate', recordPath: 'D:\\notes\\escalation.json' }, {
    ...noTestSignals, exec,
  });
  assert.deepEqual(normal, { recorded: true });
  assert.equal(calls, 1);
  const underTest = await recordLearningCandidate({ text: 'candidate' }, {
    env: { NODE_TEST_CONTEXT: 'child-v8' }, argv: ['node', 'bin/zs-run.mjs'], exec,
  });
  assert.deepEqual(underTest, { recorded: false, reason: 'geçici klasör' });
  assert.equal(calls, 1);
});

test('escalation passes its record path to the learning recorder', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'zs-escalate-recordpath-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let received;
  await runWithEscalation({
    config: {}, task: { cwd: root, title: 'Task' }, options: {}, routing: {}, escalation: false,
    selectFn: () => ({ worker: { id: 'writer' } }), refreshFn: async () => {}, log: () => {},
    runTaskFn: async () => ({ exitCode: 1, runDir: join(root, 'run'), workerLane: 'writer' }),
    learningRecorder: async (input) => { received = input; return { recorded: true }; },
  });
  assert.equal(received.recordPath, join(root, 'run', 'escalation.json'));
});
