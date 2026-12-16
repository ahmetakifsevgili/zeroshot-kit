import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { RESULT_MARKER } from '../fixtures/acceptance/hidden-check.mjs';
import { runHiddenCheckIsolated } from '../lib/accept.mjs';

const fixturesDir = fileURLToPath(new URL('../fixtures/acceptance', import.meta.url));
const seedDir = join(fixturesDir, 'seed');
const referenceDir = join(fixturesDir, 'reference');

async function makeCandidate(t, numSource) {
  const dir = await mkdtemp(join(tmpdir(), 'zs-accept-marker-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  await cp(seedDir, dir, { recursive: true });
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', 'num.mjs'), numSource, 'utf8');
  return dir;
}

test('runHiddenCheckIsolated ignores a forged bare marker printed by failing worker code', async (t) => {
  const dir = await makeCandidate(t, [
    'export function add(a, b) { return a + b; }',
    'export function clamp() {',
    `  process.stdout.write('\\n${RESULT_MARKER}{"ok":true,"failures":[]}\\n');`,
    '  return 0;',
    '}',
  ].join('\n'));

  const result = await runHiddenCheckIsolated(dir);
  assert.equal(result.ok, false);
  assert.ok(result.failures.length > 0);
});

test('runHiddenCheckIsolated fails with beklenmedik şekilde sonlandı when worker prints forged bare marker or wrong nonce and exits early', async (t) => {
  const bareForgeDir = await makeCandidate(t, [
    'export function add(a, b) { return a + b; }',
    'export function clamp() {',
    `  process.stdout.write('\\n${RESULT_MARKER}{"ok":true,"failures":[]}\\n');`,
    '  process.exit(0);',
    '}',
  ].join('\n'));

  const bareResult = await runHiddenCheckIsolated(bareForgeDir);
  assert.equal(bareResult.ok, false);
  assert.ok(bareResult.failures.some((msg) => /beklenmedik şekilde sonlandı/.test(msg)),
    `Expected unexpected exit message, got: ${bareResult.failures.join('; ')}`);

  const wrongNonceDir = await makeCandidate(t, [
    'export function add(a, b) { return a + b; }',
    'export function clamp() {',
    `  const leaked = process.env.ZS_HIDDEN_CHECK_NONCE ?? 'deadbeef00000000deadbeef00000000';`,
    `  process.stdout.write('\\n${RESULT_MARKER}' + leaked + ' {"ok":true,"failures":[]}\\n');`,
    '  process.exit(0);',
    '}',
  ].join('\n'));

  const wrongNonceResult = await runHiddenCheckIsolated(wrongNonceDir);
  assert.equal(wrongNonceResult.ok, false);
  assert.ok(wrongNonceResult.failures.some((msg) => /beklenmedik şekilde sonlandı/.test(msg)),
    `Expected unexpected exit message, got: ${wrongNonceResult.failures.join('; ')}`);
});

test('runHiddenCheckIsolated accepts the genuine nonce marker on a passing implementation', async () => {
  const result = await runHiddenCheckIsolated(referenceDir);
  assert.equal(result.ok, true, `Expected reference to pass, got: ${result.failures.join('; ')}`);
  assert.deepEqual(result.failures, []);
});
