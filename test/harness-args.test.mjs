import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { readConfig } from '../lib/config.mjs';
import { buildRuntime } from '../lib/runtime.mjs';

const configPath = new URL('../zs-kit.config.json', import.meta.url);
const gateCommand = ['node', fileURLToPath(new URL('../bin/zs-test-gate.mjs', import.meta.url))];

async function withConfig(mutator, callback) {
  const dir = await mkdtemp(join(tmpdir(), 'zs-harness-args-'));
  const path = join(dir, 'config.json');
  try {
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    mutator(config);
    await writeFile(path, JSON.stringify(config));
    await callback(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const selection = (worker, reviewer) => ({ worker, acceptance: reviewer, code: reviewer });

test('harnessArgs is applied only to the worker node', () => {
  const worker = { id: 'worker', harness: 'claude', provider: 'anthropic', model: 'haiku', harnessArgs: ['--permission-mode', 'acceptEdits'] };
  const reviewer = { id: 'reviewer', harness: 'codex', provider: 'openai', model: 'sol' };
  const runtime = buildRuntime(selection(worker, reviewer), { gateCommand });
  assert.deepEqual(runtime.nodes.worker.harnessConfig, { args: worker.harnessArgs });
  assert.equal(Object.hasOwn(runtime.nodes.acceptance, 'harnessConfig'), false);
  assert.equal(Object.hasOwn(runtime.nodes.code, 'harnessConfig'), false);
});

test('reviewerHarnessArgs is applied only to acceptance and code nodes', () => {
  const worker = { id: 'worker', harness: 'codex', provider: 'openai', model: 'sol' };
  const reviewer = { id: 'reviewer', harness: 'claude', provider: 'anthropic', model: 'sonnet', reviewerHarnessArgs: ['--review'] };
  const runtime = buildRuntime(selection(worker, reviewer), { gateCommand });
  assert.equal(Object.hasOwn(runtime.nodes.worker, 'harnessConfig'), false);
  assert.deepEqual(runtime.nodes.acceptance.harnessConfig, { args: reviewer.reviewerHarnessArgs });
  assert.deepEqual(runtime.nodes.code.harnessConfig, { args: reviewer.reviewerHarnessArgs });
});

test('forbidden harness args are rejected by config validation', async () => {
  for (const args of [
    ['--dangerously-skip-permissions'], ['--allow-dangerously-skip-permissions'],
    Array(9).fill('a'), [''], ['a'.repeat(201)], 'not-an-array',
  ]) {
    await withConfig((config) => { config.lanes[0].harnessArgs = args; }, async (path) => {
      await assert.rejects(readConfig(path), /Config lanes alanı geçersiz/);
    });
  }
});

test('absent harness args do not create harnessConfig on any node', () => {
  const worker = { id: 'worker', harness: 'codex', provider: 'openai', model: 'sol' };
  const reviewer = { id: 'reviewer', harness: 'claude', provider: 'anthropic', model: 'sonnet' };
  const runtime = buildRuntime(selection(worker, reviewer), { gateCommand });
  for (const node of ['worker', 'acceptance', 'code']) {
    assert.equal(Object.hasOwn(runtime.nodes[node], 'harnessConfig'), false);
  }
});
