import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { brainBlockLimit, brainHeader, buildBrainBlock, defaultBeyinPath, getBrainContext } from '../lib/brain.mjs';
import { defaultConfig, readConfig } from '../lib/config.mjs';
import { parseQuota } from '../lib/quota.mjs';
import { rankLanes, selectLanes } from '../lib/route.mjs';
import { runOptions, runTask } from '../lib/run.mjs';

const config = await readConfig(defaultConfig);
const graph = await readFile(new URL('../fixtures/software-change.none.graph.json', import.meta.url), 'utf8');
const quota = parseQuota([
  'codex: 5h=3% | weekly=51% | reset=00:14 | status=OK | wreset=2026-12-19 19:47',
  'antigravity: 5h=20% | weekly=62% | reset=09:21 | status=OK | wreset=2026-12-19 18:00',
].join('\n'));
const now = new Date(2026, 11, 13, 20);
const fixturePlan = async () => ({ command: 'npm test', source: 'package.json' });
const none = { block: '', records: 0, chars: 0 };

const okRecords = (records) => JSON.stringify({ records, abstained: false });
const sample = [
  { source: 'kaynak-a', title: 'Başlık A', text: 'metin a', status: 'onaylı' },
  { source: 'kaynak-b', title: 'Başlık B', text: 'metin b' },
];

async function tempRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'zs-kit-brain-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function fakeSpawn(output, code = 0) {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  setImmediate(() => {
    child.stdout.end(output && JSON.stringify(output));
    child.stderr.end();
    child.emit('close', code, null);
  });
  return child;
}

test('block lists records as one line each under the fixed header', () => {
  const { block, records, chars } = buildBrainBlock(sample);
  assert.equal(block, [
    brainHeader,
    '- Başlık A (kaynak-a) durum: onaylı: metin a',
    '- Başlık B (kaynak-b): metin b',
  ].join('\n'));
  assert.equal(records, 2);
  assert.equal(chars, block.length);
});

test('block stays within the 1200 character cap and keeps only whole or cut lines', () => {
  const long = Array.from({ length: 20 }, (_, index) => ({
    source: `src-${index}`, title: `Not ${index}`, text: 'x'.repeat(300),
  }));
  const { block, records, chars } = buildBrainBlock(long);
  assert.equal(brainBlockLimit, 1200);
  assert.ok(block.length <= 1200, `block is ${block.length} characters`);
  assert.equal(chars, block.length);
  const lines = block.split('\n');
  assert.equal(lines[0], brainHeader);
  assert.equal(lines.length - 1, records);
  assert.ok(records >= 3 && records < 20);
});

test('whitespace and newlines inside record fields cannot break the one-line format', async () => {
  const exec = async () => okRecords([{ source: 's', title: 'a\nb', text: 'line one\r\nline two', status: 'x\ny' }]);
  const { block } = await getBrainContext('q', { exec, env: {} });
  assert.equal(block.split('\n').length, 2);
  assert.equal(block.split('\n')[1], '- a b (s) durum: x y: line one line two');
});

test('getBrainContext calls the beyin context command with the shared arguments and timeout', async () => {
  const calls = [];
  const exec = async (program, args, options) => {
    calls.push({ program, args, options });
    return okRecords(sample);
  };
  const result = await getBrainContext('Parser hatası', { exec, env: { BEYIN_PATH: 'C:/vault/beyin.py' } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].program, 'py');
  assert.deepEqual(calls[0].args, ['-3', '-I', 'C:/vault/beyin.py', 'context', 'Parser hatası', '--list',
    '--limit', '5', '--no-sync', '--budget-chars', '1000', '--compact-json']);
  assert.equal(calls[0].options.timeout, 20_000);
  assert.equal(result.records, 2);
});

test('explicit beyinPath wins over BEYIN_PATH and the default path is the shared vault copy', async () => {
  const paths = [];
  const exec = async (_program, args) => { paths.push(args[2]); return okRecords(sample); };
  await getBrainContext('q', { exec, env: { BEYIN_PATH: 'env.py' }, beyinPath: 'explicit.py' });
  await getBrainContext('q', { exec, env: {} });
  assert.deepEqual(paths, ['explicit.py', defaultBeyinPath]);
  assert.equal(defaultBeyinPath, 'D:\\devhome\\AgentHub\\beyin.py');
});

test('every failure path returns an empty block without throwing', async () => {
  const failures = {
    'exec rejects (beyin missing or non-zero exit)': async () => { throw new Error('py exited with 1'); },
    'exec throws synchronously (python missing)': () => { throw Object.assign(new Error('spawn py ENOENT'), { code: 'ENOENT' }); },
    'invalid JSON': async () => 'not json',
    'empty output': async () => '',
    'non-string output': async () => undefined,
    'JSON array': async () => '[]',
    'zero records': async () => okRecords([]),
    'abstained true': async () => JSON.stringify({ records: sample, abstained: true }),
    'records is not an array': async () => JSON.stringify({ records: 'x' }),
    'records without title or text': async () => okRecords([{ source: 's', title: '', text: 'x' }, null]),
  };
  for (const [name, exec] of Object.entries(failures)) {
    assert.deepEqual(await getBrainContext('q', { exec, env: {} }), none, name);
  }
});

test('a hanging beyin command gives up at the timeout', async () => {
  const started = Date.now();
  const result = await getBrainContext('q', { exec: () => new Promise(() => {}), env: {}, timeoutMs: 30 });
  assert.deepEqual(result, none);
  assert.ok(Date.now() - started < 2000);
});

test('ZS_BRAIN=off and an empty query never call the command', async () => {
  let calls = 0;
  const exec = async () => { calls++; return okRecords(sample); };
  assert.deepEqual(await getBrainContext('q', { exec, env: { ZS_BRAIN: 'off' } }), none);
  assert.deepEqual(await getBrainContext('q', { exec, env: { ZS_BRAIN: ' OFF ' } }), none);
  assert.deepEqual(await getBrainContext('   ', { exec, env: {} }), none);
  assert.equal(calls, 0);
  assert.equal((await getBrainContext('q', { exec, env: { ZS_BRAIN: 'on' } })).records, 2);
});

test('submitted input is the brain block plus the original task while the digest keeps the original file', async (t) => {
  const root = await tempRoot(t);
  const runsRoot = await tempRoot(t);
  const cwd = await tempRoot(t);
  const input = join(root, 'input.json');
  const original = JSON.stringify({ task: 'Parser düzelt', extra: 1 }, null, 2);
  await writeFile(input, original);
  const routing = { env: {}, quota, now, redact: (value) => value };
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
  const queries = [];
  const brain = async (query) => {
    queries.push(query);
    return { block: buildBrainBlock(sample).block, records: 2, chars: buildBrainBlock(sample).chars };
  };
  let args;
  const result = await runTask(config, { title: 'Task', input, cwd }, runOptions({}), routing, selection, {
    runsRoot, resolvePlan: fixturePlan, brain, capture: async () => graph,
    spawn: (_program, spawnArgs) => { args = spawnArgs; return fakeSpawn({ runId: 'brain-run', terminalResult: { status: 'succeeded' } }); },
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(queries, ['Parser düzelt']);

  const enrichedPath = args[args.indexOf('--input') + 1];
  assert.equal(enrichedPath, join(result.runDir, 'input.json'));
  const enriched = JSON.parse(await readFile(enrichedPath, 'utf8'));
  assert.equal(enriched.task, `${buildBrainBlock(sample).block}\n\nParser düzelt`);
  assert.equal(enriched.extra, 1);

  const decision = JSON.parse(await readFile(join(result.runDir, 'decision.json'), 'utf8'));
  assert.deepEqual(decision.brain, { used: true, records: 2, chars: buildBrainBlock(sample).chars });
  assert.equal(decision.request.input, resolve(input));
  assert.equal(decision.request.inputDigest, createHash('sha256').update(original).digest('hex'));
  assert.equal(await readFile(input, 'utf8'), original);
});

test('an empty brain result keeps the original input and records brain as unused', async (t) => {
  const root = await tempRoot(t);
  const runsRoot = await tempRoot(t);
  const cwd = await tempRoot(t);
  const input = join(root, 'input.json');
  await writeFile(input, JSON.stringify({ task: 'Görev' }));
  const routing = { env: {}, quota, now, redact: (value) => value };
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
  let args;
  const result = await runTask(config, { title: 'Task', input, cwd }, runOptions({}), routing, selection, {
    runsRoot, resolvePlan: fixturePlan, brain: async () => none, capture: async () => graph,
    spawn: (_program, spawnArgs) => { args = spawnArgs; return fakeSpawn({ runId: 'plain', terminalResult: { status: 'succeeded' } }); },
  });
  assert.equal(args[args.indexOf('--input') + 1], resolve(input));
  const decision = JSON.parse(await readFile(join(result.runDir, 'decision.json'), 'utf8'));
  assert.deepEqual(decision.brain, { used: false, records: 0, chars: 0 });
});

test('dry-run plans without calling the brain', async (t) => {
  const root = await tempRoot(t);
  const runsRoot = await tempRoot(t);
  const cwd = await tempRoot(t);
  const input = join(root, 'input.json');
  await writeFile(input, JSON.stringify({ task: 'Görev' }));
  const routing = { env: {}, quota, now, redact: (value) => value };
  const selection = selectLanes(rankLanes({ lanes: config.lanes, quota, now }));
  const result = await runTask(config, { title: 'Task', input, cwd }, runOptions({ 'dry-run': true }), routing, selection, {
    runsRoot, resolvePlan: fixturePlan, capture: async () => graph,
    brain: () => { throw new Error('dry-run must not call the brain'); },
  });
  assert.equal(result.exitCode, 0);
});
