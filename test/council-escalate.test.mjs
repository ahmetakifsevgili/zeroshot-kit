import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseArgs } from 'node:util';
import { shouldConvene } from '../lib/council.mjs';
import { runWithEscalation } from '../lib/escalate.mjs';

test('shouldConvene preserves explicit, risk, and disagreement conditions', () => {
  assert.equal(shouldConvene(), false);
  assert.equal(shouldConvene({ explicit: true }), true);
  assert.equal(shouldConvene({ risk: 'critical' }), true);
  assert.equal(shouldConvene({ disagreement: true }), true);
  assert.equal(shouldConvene({ repeatedFailures: 1 }), false);
  assert.equal(shouldConvene({ repeatedFailures: 2 }), true);
  assert.equal(shouldConvene({ repeatedFailures: 4 }), true);
});

async function runScenario(t, codes) {
  const root = await mkdtemp(join(tmpdir(), 'zs-council-escalate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let index = 0;
  const lines = [];
  const result = await runWithEscalation({
    config: { escalate: false, configPath: join(root, 'settings with spaces.json') },
    task: { risk: 'small', title: 'Ödeme akışı', cwd: root },
    options: { dryRun: false, detach: false },
    routing: {},
    escalation: true,
    selectFn: (_config, _task, _routing, excluded) => ({ blocked: false, worker: { id: `w${excluded.size}` } }),
    refreshFn: async () => {},
    runTaskFn: async () => {
      const runDir = join(root, `run-${index}`);
      return { exitCode: codes[index++] ?? 1, runDir };
    },
    log: (line) => lines.push(line),
    learningRecorder: async () => ({ recorded: false }),
  });
  const record = JSON.parse(await readFile(join(root, 'run-0', 'escalation.json'), 'utf8'));
  return { record, result, lines, root };
}

test('first-attempt success does not recommend a council', async (t) => {
  const { record, result, lines } = await runScenario(t, [0]);
  assert.equal(result.exitCode, 0);
  assert.equal('councilRecommended' in record, false);
  assert.equal(lines.some((line) => line.includes('konsey önerildi')), false);
});

test('one failure followed by success does not recommend a council', async (t) => {
  const { record, result } = await runScenario(t, [1, 0]);
  assert.equal(result.exitCode, 0);
  assert.equal('councilRecommended' in record, false);
});

test('repeated final failures record a command using only accepted council flags', async (t) => {
  const { record, result, lines, root } = await runScenario(t, [1, 1, 1]);
  assert.equal(result.exitCode, 1);
  assert.equal(record.councilRecommended, true);
  assert.match(record.councilCommand, /--config/);
  assert.match(record.councilCommand, /--question/);
  assert.match(record.councilCommand, /Ödeme akışı/);
  assert.match(record.councilCommand, /3 denemede başarısız/);
  assert.doesNotMatch(record.councilCommand, /--cwd/);
  const configArg = record.councilCommand.match(/--config ("(?:[^"\\]|\\.)*")/)[1];
  const questionArg = record.councilCommand.match(/--question ("(?:[^"\\]|\\.)*")/)[1];
  const configPath = JSON.parse(configArg);
  const question = JSON.parse(questionArg);
  const flags = parseArgs({
    args: ['--config', configPath, '--question', question],
    options: {
      question: { type: 'string' }, evidence: { type: 'string' }, members: { type: 'string' },
      chair: { type: 'string' }, risk: { type: 'string' }, explicit: { type: 'boolean' },
      disagreement: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, config: { type: 'string' },
      'run-dir': { type: 'string' },
    },
    strict: true,
  });
  assert.equal(flags.values.question, question);
  assert.equal(flags.values.config, join(root, 'settings with spaces.json'));
  assert.equal(lines.filter((line) => line.includes('konsey önerildi')).length, 1);
});
