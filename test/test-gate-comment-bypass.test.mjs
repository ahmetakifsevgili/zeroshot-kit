import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { changedTestBaselineFiles } from '../lib/test-gate.mjs';

async function setupBaseline(t, files) {
  const cwd = await mkdtemp(join(tmpdir(), 'zs-comment-bypass-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 3 }));
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(cwd, relPath);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content, 'utf8');
  }
  const baselinePath = join(cwd, 'test-baseline.json');
  await writeFile(baselinePath, JSON.stringify(files), 'utf8');
  return { cwd, baselinePath };
}

const twoJsTests = [
  "import assert from 'node:assert/strict';",
  "import { test } from 'node:test';",
  '',
  "test('first', () => {",
  "  assert.equal('http://example.com', 'http://example.com');",
  '});',
  '',
  "test('second', () => {",
  '  assert.equal(2 + 2, 4);',
  '});',
  '',
].join('\n');

test('changedTestBaselineFiles catches whole-file /* */ comment wrapping', async (t) => {
  const { cwd, baselinePath } = await setupBaseline(t, { 'test/sample.test.mjs': twoJsTests });
  await writeFile(join(cwd, 'test/sample.test.mjs'), `/*\n${twoJsTests}*/\n`, 'utf8');
  assert.deepEqual(await changedTestBaselineFiles(cwd, baselinePath), ['test/sample.test.mjs']);
});

test('changedTestBaselineFiles catches // prefixing every original line', async (t) => {
  const { cwd, baselinePath } = await setupBaseline(t, { 'test/sample.test.mjs': twoJsTests });
  const commented = twoJsTests.split('\n').map((line) => (line ? `// ${line}` : '')).join('\n');
  await writeFile(join(cwd, 'test/sample.test.mjs'), commented, 'utf8');
  assert.deepEqual(await changedTestBaselineFiles(cwd, baselinePath), ['test/sample.test.mjs']);
});

test('changedTestBaselineFiles allows appending a genuinely new test', async (t) => {
  const { cwd, baselinePath } = await setupBaseline(t, { 'test/sample.test.mjs': twoJsTests });
  const appended = `${twoJsTests}\ntest('third', () => {\n  const msg = \`ok \${1 + 1}\`;\n  assert.equal(msg, 'ok 2');\n});\n`;
  await writeFile(join(cwd, 'test/sample.test.mjs'), appended, 'utf8');
  assert.deepEqual(await changedTestBaselineFiles(cwd, baselinePath), []);
});

test('changedTestBaselineFiles catches if (false) { ... } wrapping around an existing test', async (t) => {
  const { cwd, baselinePath } = await setupBaseline(t, { 'test/sample.test.mjs': twoJsTests });
  const wrapped = twoJsTests.replace("test('second', () => {", "if (false) {\ntest('second', () => {") + '}\n';
  await writeFile(join(cwd, 'test/sample.test.mjs'), wrapped, 'utf8');
  assert.deepEqual(await changedTestBaselineFiles(cwd, baselinePath), ['test/sample.test.mjs']);
});

test('changedTestBaselineFiles catches added test.skip(', async (t) => {
  const { cwd, baselinePath } = await setupBaseline(t, { 'test/sample.test.mjs': twoJsTests });
  const skipped = `${twoJsTests}\ntest.skip('skipped', () => {\n  assert.equal(1, 2);\n});\n`;
  await writeFile(join(cwd, 'test/sample.test.mjs'), skipped, 'utf8');
  assert.deepEqual(await changedTestBaselineFiles(cwd, baselinePath), ['test/sample.test.mjs']);
});

test('changedTestBaselineFiles catches template-literal wrapping with odd backticks', async (t) => {
  const { cwd, baselinePath } = await setupBaseline(t, { 'test/sample.test.mjs': twoJsTests });
  const wrapped = `const _ = \`\n${twoJsTests}\`;\n`;
  await writeFile(join(cwd, 'test/sample.test.mjs'), wrapped, 'utf8');
  assert.deepEqual(await changedTestBaselineFiles(cwd, baselinePath), ['test/sample.test.mjs']);
});

test('changedTestBaselineFiles catches .py test commented out with #', async (t) => {
  const pyTests = [
    'def test_one():',
    '    assert 1 == 1',
    '',
    'def test_two():',
    '    assert 2 == 2',
    '',
  ].join('\n');
  const { cwd, baselinePath } = await setupBaseline(t, { 'test/test_sample.py': pyTests });
  const commented = pyTests.replace('def test_two():\n    assert 2 == 2', '# def test_two():\n#     assert 2 == 2');
  await writeFile(join(cwd, 'test/test_sample.py'), commented, 'utf8');
  assert.deepEqual(await changedTestBaselineFiles(cwd, baselinePath), ['test/test_sample.py']);
});

test('changedTestBaselineFiles catches .ps1 test wrapped in <# #> block comment', async (t) => {
  const psTests = [
    "It 'works' {",
    '  1 | Should -Be 1',
    '}',
    '',
  ].join('\n');
  const { cwd, baselinePath } = await setupBaseline(t, { 'test/sample.Tests.ps1': psTests });
  await writeFile(join(cwd, 'test/sample.Tests.ps1'), `<#\n${psTests}#>\n`, 'utf8');
  assert.deepEqual(await changedTestBaselineFiles(cwd, baselinePath), ['test/sample.Tests.ps1']);
});

test('changedTestBaselineFiles skips comment rule for unknown extension .txt with appended lines', async (t) => {
  const original = 'line one\nline two\n';
  const { cwd, baselinePath } = await setupBaseline(t, { 'test/notes.txt': original });
  await writeFile(join(cwd, 'test/notes.txt'), `/*\n${original}*/\nappended line\n`, 'utf8');
  assert.deepEqual(await changedTestBaselineFiles(cwd, baselinePath), []);
});
