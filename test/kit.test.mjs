import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { patchSoftwareChange, reviewerScopeInstruction, setupBinding, testGateBinding } from '../lib/graph.mjs';
import { parseQuota } from '../lib/quota.mjs';
import { chooseLanes } from '../lib/route.mjs';
import { buildRuntime } from '../lib/runtime.mjs';
import { matchesTestGlob, parseTestGateArgs, testEnvironment, testGateArgs, testGlobList } from '../lib/test-gate.mjs';

const graph = JSON.parse(readFileSync(new URL('../fixtures/software-change.none.graph.json', import.meta.url)));
const schema = JSON.parse(readFileSync(new URL('../docs-ref/graph.schema.json', import.meta.url)));
const config = JSON.parse(readFileSync(new URL('../zs-kit.config.json', import.meta.url)));
const gateCommand = ['node', resolve('bin/zs-test-gate.mjs')];
const codex = 'codex: 5h=3% | weekly=51% | reset=00:14 | status=OK | wreset=2026-12-19 19:47 | wleft=5d23h';
const google = 'antigravity: 5h=20.5% | weekly=62% | reset=09:21 | status=OK | wreset=2026-12-19 18:00 | wleft=5d21h10m';
const now = new Date(2026, 11, 13, 20, 0);
const choices = (rows, thresholds, lanes = config.lanes) => chooseLanes({ lanes, quota: parseQuota(rows), now, thresholds });

test('parseQuota reads CRLF, decimals and weekly reset duration by provider', () => {
  const quota = parseQuota(`\uFEFF${codex}\r\n${google}`);
  assert.deepEqual(quota.codex, {
    row: codex, h5: 3, weekly: 51, reset: '00:14', status: 'OK',
    wreset: '2026-12-19 19:47', wleftHours: 143,
  });
  assert.equal(quota.antigravity.h5, 20.5);
  assert.equal(quota.antigravity.wleftHours, 141 + 10 / 60);
  assert.equal(quota['antigravity-claude'].status, 'UNKNOWN');
  assert.equal(quota.claude.row, null);
  assert.equal(parseQuota(codex.replace('OK', 'SKIP')).codex.status, 'SKIP');
  const unknown = 'antigravity-claude: 5h=N/A | weekly=N/A | reset=N/A | status=UNKNOWN | wreset=N/A | wleft=N/A';
  assert.equal(parseQuota(unknown)['antigravity-claude'].row, unknown);
});

test('parseQuota treats missing, malformed, impossible and duplicate rows as UNKNOWN', () => {
  for (const rows of [
    '', 'codex: incomplete', `${codex}\n${codex}`, codex.replace('3%', '101%'),
    codex.replace('00:14', '24:01'), codex.replace('12-19', '02-30'), codex.replace('5d23h', ''),
  ]) {
    assert.equal(parseQuota(rows).codex.status, 'UNKNOWN', rows);
  }
});

test('chooseLanes chooses the lower max usage, gives both reviews to a different family and keeps stable ties', () => {
  const selection = choices(`${google}\n${codex}`);
  assert.equal(selection.worker.id, 'codex-sol');
  assert.equal(selection.acceptance.id, 'agy-neon');
  assert.equal(selection.code, selection.acceptance);
  assert.match(selection.reason, /aynı aile/);
  assert.equal(choices(`${google.replace('62%', '51%')}\n${codex}`).worker.id, 'agy-neon');
});

test('chooseLanes blocks missing family or quota and treats thresholds as exclusive', () => {
  assert.match(choices(codex).reason, /farklı aileden/);
  assert.equal(choices('').blocked, true);
  for (const rows of [codex.replace('3%', '80%'), codex.replace('51%', '95%'), codex.replace('OK', 'SKIP')]) {
    assert.equal(choices(`${rows}\n${google}`).blocked, true);
  }
  assert.equal(choices(`${google}\n${codex}`, { h5: 20.5 }).blocked, true);
  const sameFamily = config.lanes.map((lane) => ({ ...lane, family: 'common' }));
  assert.equal(chooseLanes({ lanes: sameFamily, quota: parseQuota(`${google}\n${codex}`), now }).blocked, true);
});

test('chooseLanes prioritizes weekly reset within 24 hours with at least 10% remaining', () => {
  const near = google.replace('2026-12-19 18:00', '2026-12-14 20:00').replace('62%', '90%');
  assert.equal(choices(`${near}\n${codex}`).worker.id, 'agy-neon');
  for (const row of [near.replace('90%', '90.1%'), near.replace('20:00', '20:01'), near.replace('12-14', '12-12')]) {
    assert.equal(choices(`${row}\n${codex}`).worker.id, 'codex-sol');
  }
});

test('Claude is a reviewer fallback and applies its own exclusive thresholds', () => {
  const claude = codex.replace('codex:', 'claude:').replace('51%', '10%').replace('12-19', '12-14');
  const googleFirst = google.replace('62%', '41%');
  const lanes = config.lanes.filter(({ id }) => id !== 'claude-haiku');
  assert.equal(choices(`${googleFirst}\n${codex}\n${claude}`).acceptance.id, 'codex-sol');
  const fallback = choices(`${googleFirst}\n${claude.replace('3%', '30%')}`, { h5: 25, weekly: 60 });
  assert.equal(fallback.acceptance.id, 'claude-sonnet');
  for (const row of [claude.replace('3%', '40%'), claude.replace('10%', '60%')]) {
    assert.equal(choices(`${googleFirst}\n${row}`, undefined, lanes).blocked, true);
  }
  assert.equal(choices(claude).blocked, true);
});

test('payg policies require a ready connection and preserve subscription reviewer and family rules', () => {
  const payg = { ...config.lanes.find(({ id }) => id === 'or-deepseek-flash'), enabled: true, roles: ['worker', 'reviewer'] };
  const lanes = [...config.lanes.filter(({ billing }) => billing !== 'payg'), payg];
  const readyPayg = new Set([payg.id]);
  const input = { lanes, readyPayg, quota: parseQuota(`${google}\n${codex}`), now };
  assert.equal(chooseLanes(input).worker.id, 'codex-sol');
  const preferred = chooseLanes({ ...input, workerPolicy: 'payg-first' });
  assert.equal(preferred.worker.id, payg.id);
  assert.equal(preferred.acceptance.id, 'codex-sol');
  assert.equal(chooseLanes({ ...input, quota: parseQuota('') }).blocked, true);
  const reviewerOnly = lanes.map((lane) => lane.billing === 'payg' ? lane : { ...lane, roles: ['reviewer'] });
  assert.equal(chooseLanes({ ...input, lanes: reviewerOnly }).worker.id, payg.id);
  assert.match(chooseLanes({ ...input, readyPayg: new Set(), workerPolicy: 'payg-first' }).reason, /anahtar yok/);
});

test('patchSoftwareChange gates reviews and promotes rejection feedback into the next worker input', () => {
  const before = structuredClone(graph);
  const patched = patchSoftwareChange(graph, { gateCommand });
  const loop = patched.root.children[0];
  const iteration = loop.body;
  const [worker, workerResult] = iteration.children;
  const gate = workerResult.otherwise;
  const [verifier, choice] = gate.children;
  const originalReviews = before.root.children[0].body.children[1].otherwise;
  const expectedReviews = structuredClone(originalReviews);
  for (const reviewer of expectedReviews.children[0].branches) {
    if (reviewer.name === 'acceptance' || reviewer.name === 'code') {
      reviewer.instructions += ` ${reviewerScopeInstruction}`;
    }
  }
  assert.deepEqual(graph, before);
  assert.deepEqual(workerResult.branches, before.root.children[0].body.children[1].branches);
  assert.equal(verifier.name, 'tests');
  assert.deepEqual(verifier.signals, { verdict: ['accepted', 'rejected'] });
  assert.equal(verifier.diagnostic.fields.message.type.kind, 'string');
  assert.equal(Object.hasOwn(verifier, 'instructions'), false);
  assert.deepEqual(choice.otherwise, expectedReviews);
  assert.equal(choice.otherwise.children[0].name, 'parallel_reviews');
  assert.deepEqual(choice.branches[0].when.labels, ['crash', 'malformed', 'refusal', 'timeout']);
  assert.equal(choice.branches[0].node.kind, 'fail');
  const rejection = choice.branches[1];
  assert.deepEqual(rejection.when.value, { source: 'signal', name: 'tests', field: 'verdict' });
  assert.deepEqual(rejection.when.labels, ['rejected']);
  assert.equal(rejection.node.kind, 'map');
  assert.deepEqual(rejection.node.over, originalReviews.children[1].otherwise.over);
  assert.deepEqual(verifier.writeBindings, [
    { target: ['phase', 'after'], value: { node: 'tests', channel: 'signal', path: ['verdict'] } },
    { target: ['codeFeedback'], value: { node: 'tests', channel: 'diagnostic', path: ['message'] } },
  ]);
  for (const scope of [workerResult, gate, iteration, loop]) {
    assert.ok(scope.promotedStatePaths.some((path) => path.join('.') === 'codeFeedback'));
    assert.ok(scope.promotedStatePaths.some((path) => path.join('.') === 'phase'));
  }
  assert.deepEqual(worker.inputBindings.find(({ target }) => target[0] === 'codeFeedback'), {
    target: ['codeFeedback'], value: { source: 'state', path: ['codeFeedback'] },
  });
  assert.match(worker.instructions, /\[tests\]/);

  for (const node of [gate, verifier, choice, rejection.node, rejection.node.body, choice.branches[0].node]) {
    const rule = schema.$defs.GraphNode.oneOf.find(({ properties }) => properties.kind.const === node.kind);
    for (const key of rule.required) assert.ok(Object.hasOwn(node, key), `${node.name}.${key} is required`);
    for (const key of Object.keys(node)) assert.ok(Object.hasOwn(rule.properties, key), `${node.name}.${key} is unknown`);
  }
  assert.throws(() => patchSoftwareChange({ root: {} }, { gateCommand }), /Unsupported/);
  assert.throws(() => patchSoftwareChange(graph, { gateCommand: ['node', 'relative.mjs'] }), /absolute gate path/);
});

test('buildRuntime configures the worker session, cross-provider reviews and script binding', () => {
  const selection = choices(`${google}\n${codex}`);
  assert.deepEqual(buildRuntime(selection, { gateCommand }), {
    harness: 'codex', provider: 'openai', workspaceCheckpoints: false,
    activeMemory: { repository: false, graph: false }, globalAgents: { postmortem: { enabled: false } },
    nodes: {
      worker: { kind: 'agent', model: 'gpt-6.2-sol', effort: 'medium', sessionScope: 'node_instance' },
      acceptance: { kind: 'agent', model: 'gemini-4-neon-medium', lane: { harness: 'antigravity', provider: 'google' } },
      code: { kind: 'agent', model: 'gemini-4-neon-medium', lane: { harness: 'antigravity', provider: 'google' } },
      tests: { kind: 'script', command: gateCommand },
    },
  });
  assert.equal(buildRuntime(selection, { gateCommand, postmortem: true }).globalAgents.postmortem.enabled, true);
});

test('testGateBinding accepts literal command and timeout pairs and rejects invalid arguments', () => {
  const command = [...gateCommand, '--command', 'npm --prefix web test', '--timeout', '0.2'];
  assert.deepEqual(testGateBinding(command), { kind: 'script', command });
  assert.deepEqual(testGateBinding(command.slice(0, 4)).command, command.slice(0, 4));
  assert.throws(() => testGateBinding([...command, '--unknown', 'value']), /Unknown test gate flag/);
  assert.throws(() => testGateBinding([...command, '--timeout', '1']), /Duplicate test gate flag/);
  assert.throws(() => testGateBinding([...gateCommand, '--command']), /requires a string value/);
  assert.throws(() => testGateBinding([...gateCommand, '--timeout', '1']), /requires --command/);
  assert.throws(() => testGateBinding([...gateCommand, '--command', ' ']), /nonempty command/);
  assert.throws(() => testGateBinding([...gateCommand, '--command', 'npm test', '--timeout', '0']), /milliseconds/);
});

test('testGateBinding accepts pinned source, digest, env names and --allow-no-tests and rejects inconsistent pins', () => {
  const digest = 'a'.repeat(64);
  const pinned = [...gateCommand, '--command', 'npm test', '--timeout', '5', '--source', 'package.json',
    '--entry-digest', digest, '--test-env', 'FOO,BAR_1'];
  assert.equal(testGateBinding(pinned).command.length, pinned.length);
  assert.equal(testGateBinding([...gateCommand, '--allow-no-tests']).command.at(-1), '--allow-no-tests');
  assert.equal(testGateBinding([...gateCommand, '--source', 'none', '--entry-digest', digest]).kind, 'script');
  assert.throws(() => testGateBinding([...gateCommand, '--allow-no-tests', '--allow-no-tests']), /Duplicate/);
  assert.throws(() => testGateBinding([...gateCommand, '--command', 'npm test', '--source', 'none']), /mutually exclusive/);
  assert.throws(() => testGateBinding([...gateCommand, '--source', 'zs-kit.json']), /mutually exclusive/);
  assert.throws(() => testGateBinding([...gateCommand, '--source', 'bogus']), /Unknown test command source/);
  assert.throws(() => testGateBinding([...gateCommand, '--entry-digest', 'abc']), /sha256/);
  assert.throws(() => testGateBinding([...gateCommand, '--test-env', 'BAD NAME']), /environment variable names/);
});

test('testGateArgs pins plan fields and the allow-no-tests flag in argv', () => {
  const digest = 'b'.repeat(64);
  const plan = { command: 'npm test', timeoutSec: 30, source: 'zs-kit.json', entryDigest: digest, testEnv: ['TOKEN_A'] };
  assert.deepEqual(testGateArgs({ testPlan: plan }), [
    '--command', 'npm test', '--timeout', '30', '--source', 'zs-kit.json', '--entry-digest', digest, '--test-env', 'TOKEN_A',
  ]);
  assert.deepEqual(testGateArgs({ testPlan: { source: 'none', entryDigest: digest, testEnv: [] }, allowNoTests: true }), [
    '--source', 'none', '--entry-digest', digest, '--allow-no-tests',
  ]);
  assert.deepEqual(testGateArgs({}), []);
  assert.deepEqual(testGateArgs({ testCommand: 'npm test', testTimeout: 3 }), ['--command', 'npm test', '--timeout', '3']);
});

test('patchSoftwareChange can run a setup script node before the author and stop with setup_failed', () => {
  const setupCommand = ['node', resolve('bin/zs-setup.mjs'), '--command', 'npm ci'];
  const patched = patchSoftwareChange(graph, { gateCommand, setupCommand });
  const [setup, setupResult] = patched.root.children;
  assert.equal(setup.name, 'setup');
  assert.equal(setup.kind, 'verifier');
  assert.deepEqual(setup.writeBindings, []);
  assert.equal(setupResult.kind, 'choice');
  assert.deepEqual(setupResult.branches.map(({ node }) => [node.kind, node.reason]), [['fail', 'setup_failed'], ['fail', 'setup_failed']]);
  assert.deepEqual(setupResult.branches[1].when.labels, ['rejected']);
  assert.equal(setupResult.otherwise.name, 'run_change');
  assert.deepEqual(setupResult.otherwise.children.map(({ name }) => name), ['change_loop', 'change_attempts_exhausted']);
  assert.equal(patchSoftwareChange(graph, { gateCommand }).root.children[0].name, 'change_loop');
  assert.deepEqual(setupBinding(setupCommand), { kind: 'script', command: setupCommand });
  assert.throws(() => setupBinding(['node', 'relative.mjs']), /absolute setup path/);
  assert.throws(() => patchSoftwareChange(graph, { gateCommand, setupCommand: ['node', resolve('bin/zs-setup.mjs'), '--link', '../x', '--source-root', resolve('.')] }), /inside the checkout/);
  for (const node of [setup, setupResult, setupResult.otherwise]) {
    const rule = schema.$defs.GraphNode.oneOf.find(({ properties }) => properties.kind.const === node.kind);
    for (const key of rule.required) assert.ok(Object.hasOwn(node, key), `${node.name}.${key} is required`);
    for (const key of Object.keys(node)) assert.ok(Object.hasOwn(rule.properties, key), `${node.name}.${key} is unknown`);
  }
});

test('testGateArgs and testGateBinding pin testFiles digests and --allow-test-edits and validate globs', () => {
  const digest = 'c'.repeat(64);
  const testFiles = { 'test/a.test.mjs': digest };
  const plan = { command: 'npm test', timeoutSec: 10, source: 'zs-kit.json', entryDigest: digest, testEnv: [], testFiles };
  const pinned = testGateArgs({ testPlan: plan });
  assert.deepEqual(pinned, [
    '--command', 'npm test', '--timeout', '10', '--source', 'zs-kit.json',
    '--entry-digest', digest, '--test-files', JSON.stringify(testFiles),
  ]);
  assert.equal(testGateBinding([...gateCommand, ...pinned]).kind, 'script');

  const editable = testGateArgs({ testPlan: plan, allowTestEdits: true });
  assert.equal(editable.includes('--allow-test-edits'), true);
  assert.equal(editable.includes('--test-files'), false);
  assert.equal(testGateBinding([...gateCommand, ...editable]).kind, 'script');

  assert.throws(() => testGateArgs({ allowTestEdits: 'yes' }), /boolean/);
  assert.throws(() => testGateBinding([...gateCommand, '--allow-test-edits', '--allow-test-edits']), /Duplicate/);
  assert.throws(() => testGateBinding([...gateCommand, '--test-files', 'not-json']), /JSON object/);
  assert.throws(() => testGateBinding([...gateCommand, '--test-files', JSON.stringify({ '../escape.js': digest })]), /inside the checkout/);
  assert.throws(() => testGateBinding([...gateCommand, '--test-files', JSON.stringify({ 'test/a.js': 'short' })]), /sha256/);

  assert.equal(matchesTestGlob('test/a.js'), true);
  assert.equal(matchesTestGlob('foo.test.mjs'), true);
  assert.equal(matchesTestGlob('src/deep/bar.spec.ts'), true);
  assert.equal(matchesTestGlob('__tests__/x/y.js'), true);
  assert.equal(matchesTestGlob('src/app.js'), false);
  assert.equal(matchesTestGlob('checks/one.js', testGlobList(['checks/**'])), true);
  assert.throws(() => testGlobList('test/**'), /list of glob patterns/);
});

test('testGateArgs pins a persistent test baseline as one argv path', () => {
  const digest = 'd'.repeat(64);
  const plan = { command: 'npm test', timeoutSec: 10, source: 'zs-kit.json', entryDigest: digest,
    testEnv: [], testFiles: { 'test/a.test.mjs': digest } };
  const baselinePath = 'runs/2026-12-14/test-baseline.json';
  const args = testGateArgs({ testPlan: plan, testBaseline: baselinePath });
  assert.equal(args.at(-2), '--test-baseline');
  assert.equal(args.at(-1), baselinePath);
  assert.equal(parseTestGateArgs(args).testBaseline, baselinePath);
  assert.throws(() => parseTestGateArgs([...args, '--test-baseline', baselinePath]), /Duplicate/);
  assert.throws(() => parseTestGateArgs([...args, '--test-files', JSON.stringify({ 'test/other.test.js': digest })]), /cannot be combined/);
});

test('testEnvironment forwards only explicit allowlisted names plus testEnv and blocks NODE_* and NPM_CONFIG_* prefixes', () => {
  const env = {
    PATH: '/bin',
    NODE_ENV: 'test',
    NODE_OPTIONS: '--require evil.js',
    NODE_AUTH_TOKEN: 'secret-node-token',
    npm_config_cache: '/tmp/cache',
    npm_config_userconfig: '/tmp/.npmrc',
    npm_config__authToken: 'secret-npm-token',
    CUSTOM_ALLOWED: 'ok',
    CUSTOM_SECRET: 'nope',
  };
  const filtered = testEnvironment(env, ['CUSTOM_ALLOWED']);
  assert.deepEqual(filtered, {
    PATH: '/bin',
    NODE_ENV: 'test',
    npm_config_cache: '/tmp/cache',
    npm_config_userconfig: '/tmp/.npmrc',
    CUSTOM_ALLOWED: 'ok',
  });
});
