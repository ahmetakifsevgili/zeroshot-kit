import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runWithEscalation } from '../lib/escalate.mjs';

async function makeHarness(t, {
  codes = [1, 1, 1],
  task = { risk: 'small', title: 'Örnek Görev', cwd: 'D:/repos/demo-app', task_id: 'T-20261216-100000-abcd' },
  config = { escalate: false, councilAuto: true },
  options = { dryRun: false, detach: false },
  terminalResults = [],
  writeDecision = true,
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'zs-council-auto-esc-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const calls = [];
  const logs = [];
  const learningCalls = [];
  const councilCalls = [];

  const selectFn = (_cfg, selectedTask, _routing, excluded) => ({
    blocked: false,
    worker: { id: `writer-${calls.length}` },
    excluded: [...excluded],
    risk: selectedTask.risk,
  });

  const runTaskFn = async (_cfg, selectedTask, _opts, _routing, selection) => {
    const index = calls.length;
    const runDir = join(root, `run-${index}`);
    await mkdir(runDir, { recursive: true });
    if (writeDecision) {
      await writeFile(join(runDir, 'decision.json'), `${JSON.stringify({ runIndex: index, risk: selectedTask.risk }, null, 2)}\n`, 'utf8');
    }
    calls.push({ risk: selectedTask.risk, lane: selection.worker.id, runDir });
    return {
      exitCode: codes[index] ?? 1,
      runDir,
      workerLane: selection.worker.id,
      ...(terminalResults[index] ? { terminalResult: terminalResults[index] } : {}),
    };
  };

  const refreshFn = async () => {};
  const log = (line) => logs.push(line);
  const learningRecorder = async (payload) => {
    learningCalls.push(payload);
    return { recorded: true };
  };

  return {
    root,
    calls,
    logs,
    learningCalls,
    councilCalls,
    run: (overrides = {}) => runWithEscalation({
      config,
      task,
      options,
      routing: {},
      escalation: true,
      runTaskFn,
      selectFn,
      refreshFn,
      log,
      learningRecorder,
      councilRunner: async (params) => {
        councilCalls.push(params);
        return {
          status: 'completed',
          trigger: params.trigger.reason,
          councilDir: params.councilDir,
          synthesisPath: join(params.councilDir, 'synthesis.md'),
          decision: 'Karar: Modülü iki parçaya böl.',
        };
      },
      ...overrides,
    }),
  };
}

test('three failures call councilRunner once, update escalation.json and final decision.json, and record council decision to brain', async (t) => {
  const h = await makeHarness(t, { codes: [1, 1, 1] });
  const result = await h.run();

  assert.equal(result.exitCode, 1);
  assert.equal(h.calls.length, 3);
  assert.equal(h.councilCalls.length, 1);

  const expectedCouncilDir = join(h.root, 'run-0', 'council');
  assert.equal(h.councilCalls[0].councilDir, expectedCouncilDir);
  assert.equal(h.councilCalls[0].trigger.reason, 'repeated_failures');

  const escalation = JSON.parse(await readFile(join(h.root, 'run-0', 'escalation.json'), 'utf8'));
  assert.equal(escalation.councilRecommended, true);
  assert.equal(escalation.council.status, 'completed');
  assert.equal(escalation.council.trigger, 'repeated_failures');
  assert.equal(escalation.council.councilDir, expectedCouncilDir);
  assert.equal(escalation.council.synthesisPath, join(expectedCouncilDir, 'synthesis.md'));

  const finalDecision = JSON.parse(await readFile(join(h.root, 'run-2', 'decision.json'), 'utf8'));
  assert.deepEqual(finalDecision.council, {
    status: 'completed',
    trigger: 'repeated_failures',
    councilDir: expectedCouncilDir,
    synthesisPath: join(expectedCouncilDir, 'synthesis.md'),
  });

  // First call is escalation failure candidate, second call is council decision
  assert.equal(h.learningCalls.length, 2);
  const councilBrainCall = h.learningCalls[1];
  assert.ok(councilBrainCall.text.startsWith('Konsey kararı'));
  assert.match(councilBrainCall.text, /Örnek Görev/);
  assert.match(councilBrainCall.text, /repeated_failures/);
  assert.match(councilBrainCall.text, /Karar: Modülü iki parçaya böl\./);
  assert.ok(councilBrainCall.text.includes(join(expectedCouncilDir, 'synthesis.md')));
  assert.equal(councilBrainCall.source, '');
  assert.equal(councilBrainCall.scope, 'demo-app');
  assert.equal(councilBrainCall.recordPath, join(expectedCouncilDir, 'synthesis.md'));
  assert.equal(councilBrainCall.session, 'T-20261216-100000-abcd');
});

test('dryRun does not call councilRunner', async (t) => {
  const h = await makeHarness(t, {
    codes: [1],
    task: { risk: 'critical', council: true, title: 'Dry', cwd: 'D:/repos/demo-app' },
    options: { dryRun: true, detach: false },
  });
  await h.run({ escalation: false });
  assert.equal(h.councilCalls.length, 0);
});

test('councilAuto false does not call councilRunner', async (t) => {
  const h = await makeHarness(t, {
    codes: [1, 1, 1],
    config: { escalate: true, councilAuto: false },
  });
  await h.run();
  assert.equal(h.councilCalls.length, 0);
  const escalation = JSON.parse(await readFile(join(h.root, 'run-0', 'escalation.json'), 'utf8'));
  assert.equal(escalation.council, undefined);
});

test('skipped council logs skip reason, writes council field, and does not send council record to brain', async (t) => {
  const h = await makeHarness(t, { codes: [1, 1, 1] });
  await h.run({
    councilRunner: async (params) => {
      h.councilCalls.push(params);
      return { status: 'skipped', reason: 'kota okunamadı: offline' };
    },
  });

  assert.equal(h.councilCalls.length, 1);
  assert.ok(h.logs.some((line) => line.includes('Konsey atlandı: kota okunamadı: offline')));

  const escalation = JSON.parse(await readFile(join(h.root, 'run-0', 'escalation.json'), 'utf8'));
  assert.equal(escalation.council.status, 'skipped');
  assert.equal(escalation.council.trigger, 'repeated_failures');
  assert.equal(escalation.council.reason, 'kota okunamadı: offline');

  const finalDecision = JSON.parse(await readFile(join(h.root, 'run-2', 'decision.json'), 'utf8'));
  assert.equal(finalDecision.council.status, 'skipped');
  assert.equal(finalDecision.council.reason, 'kota okunamadı: offline');

  // Only the escalation failure candidate was recorded; no 'Konsey kararı' call
  assert.equal(h.learningCalls.length, 1);
  assert.ok(!h.learningCalls[0].text.startsWith('Konsey kararı'));
});

test('critical task with opt-in --council triggers council on exit 0 and records only council decision to brain', async (t) => {
  const h = await makeHarness(t, {
    codes: [0],
    task: { risk: 'critical', council: true, title: 'Kritik', cwd: 'D:/repos/demo-app' },
  });
  const result = await h.run({ escalation: false });
  assert.equal(result.exitCode, 0);
  assert.equal(h.councilCalls.length, 1);
  assert.equal(h.councilCalls[0].trigger.reason, 'critical_opt_in');
  assert.equal(h.learningCalls.length, 1);
  assert.ok(h.learningCalls[0].text.startsWith('Konsey kararı'));
});
