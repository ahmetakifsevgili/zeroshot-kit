import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runWithEscalation } from '../lib/escalate.mjs';
import { defaultConfig, readConfig, readJson } from '../lib/config.mjs';

async function harness(t, { codes, risks = ['small', 'normal', 'critical'], blockedAt } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'zs-escalate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const selections = [];
  const calls = [];
  let refreshes = 0;
  const config = { escalate: false };
  const task = { risk: 'small' };
  const options = { dryRun: false, detach: false };
  const routing = {};
  const selectFn = (_config, selectedTask, _routing, excluded) => {
    selections.push({ risk: selectedTask.risk, excluded: [...excluded] });
    if (blockedAt === selections.length) return { blocked: true, reason: 'blocked-by-quota' };
    const index = selections.length - 1;
    return { blocked: false, worker: { id: `writer-${index}` } };
  };
  const runTaskFn = async (_config, selectedTask, _options, _routing, selection) => {
    const index = calls.length;
    const runDir = join(root, `run-${index}`);
    calls.push({ risk: selectedTask.risk, lane: selection.worker.id });
    return { exitCode: codes?.[index] ?? 1, runDir, workerLane: selection.worker.id };
  };
  const refreshFn = async () => { refreshes++; };
  const log = () => {};
  return { root, config, task, options, routing, selections, calls, get refreshes() { return refreshes; },
    run: (overrides = {}) => runWithEscalation({ config, task, options, routing, runTaskFn, selectFn, refreshFn, log, ...overrides }) };
}

test('success on first attempt does not escalate', async (t) => {
  const h = await harness(t, { codes: [0] });
  const result = await h.run({ escalation: true });
  assert.equal(result.exitCode, 0);
  assert.equal(h.calls.length, 1);
  assert.equal(h.refreshes, 0);
});

test('failure with escalation off does not escalate', async (t) => {
  const h = await harness(t, { codes: [1] });
  await h.run();
  assert.equal(h.calls.length, 1);
});

test('small failure retries at normal and excludes failed writer', async (t) => {
  const h = await harness(t, { codes: [1, 0] });
  const result = await h.run({ escalation: true });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(h.selections.map(({ risk }) => risk), ['small', 'normal']);
  assert.deepEqual(h.selections[1].excluded, ['writer-0']);
  assert.equal(h.refreshes, 1);
  const record = JSON.parse(await readFile(join(h.root, 'run-0', 'escalation.json'), 'utf8'));
  assert.deepEqual(record, { attempts: [
    { risk: 'small', workerLane: 'writer-0', runDir: join(h.root, 'run-0'), exitCode: 1 },
    { risk: 'normal', workerLane: 'writer-1', runDir: join(h.root, 'run-1'), exitCode: 0 },
  ], final: { exitCode: 0, runDir: join(h.root, 'run-1') } });
});

for (const exitCode of [2, 3, 5]) {
  test(`exit ${exitCode} does not escalate`, async (t) => {
    const h = await harness(t, { codes: [exitCode] });
    await h.run({ escalation: true });
    assert.equal(h.calls.length, 1);
  });
}

for (const option of ['detach', 'dryRun']) {
  test(`${option} does not escalate`, async (t) => {
    const h = await harness(t, { codes: [1] });
    h.options[option] = true;
    await h.run({ escalation: true });
    assert.equal(h.calls.length, 1);
  });
}

test('stops after critical', async (t) => {
  const h = await harness(t, { codes: [1, 1, 1] });
  await h.run({ escalation: true });
  assert.deepEqual(h.selections.map(({ risk }) => risk), ['small', 'normal', 'critical']);
  assert.equal(h.calls.length, 3);
});

test('blocked escalation keeps last real exit code and stops', async (t) => {
  const h = await harness(t, { codes: [1], blockedAt: 2 });
  const result = await h.run({ escalation: true });
  assert.equal(result.exitCode, 1);
  assert.equal(h.calls.length, 1);
  assert.equal(h.selections.length, 2);
});

test('config escalation defaults to false and rejects non-boolean values', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'zs-escalate-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'config.json');
  const config = await readJson(defaultConfig);
  delete config.escalate;
  await writeFile(path, JSON.stringify(config));
  assert.equal((await readConfig(path)).escalate, false);
  config.escalate = 'yes';
  await writeFile(path, JSON.stringify(config));
  await assert.rejects(readConfig(path), /escalate alanı boolean olmalı/);
});
