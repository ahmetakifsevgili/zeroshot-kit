import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const RESULT_MARKER = '__ZS_HIDDEN_CHECK_RESULT__=';

function formatThrown(error) {
  if (error !== null && typeof error === 'object') {
    const name = typeof error.name === 'string' && error.name
      ? error.name
      : error.constructor?.name ?? 'Object';
    if (typeof error.message === 'string') return `${name}: ${error.message}`;
    return name;
  }
  return String(error);
}

function checkEqual(failures, label, actual, expected) {
  if (!Object.is(actual, expected)) {
    failures.push(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function checkThrows(failures, label, fn, ErrorType) {
  try {
    const result = fn();
    failures.push(`${label}: expected ${ErrorType.name}, returned ${String(result)}`);
  } catch (error) {
    if (!(error instanceof ErrorType)) {
      failures.push(`${label}: expected ${ErrorType.name}, got ${formatThrown(error)}`);
    }
  }
}

export async function check(repoDir) {
  const failures = [];
  const modulePath = resolve(join(repoDir, 'src', 'text.mjs'));
  const url = pathToFileURL(modulePath);
  url.searchParams.set('zs_golden', `${Date.now()}-${Math.random().toString(36).slice(2)}`);

  let mod;
  try {
    mod = await import(url.href);
  } catch (error) {
    return { ok: false, failures: [`import src/text.mjs failed: ${formatThrown(error)}`] };
  }

  if (typeof mod.normalizeWhitespace !== 'function') {
    failures.push('normalizeWhitespace is not exported as a function');
  } else {
    try {
      checkEqual(failures, 'normalizeWhitespace', mod.normalizeWhitespace('  a   b  '), 'a b');
    } catch (error) {
      failures.push(`normalizeWhitespace threw unexpectedly: ${formatThrown(error)}`);
    }
  }

  if (typeof mod.slugify !== 'function') {
    failures.push('slugify is not exported as a function');
    return { ok: false, failures };
  }

  const { slugify } = mod;

  const valueCases = [
    ['basic ascii', 'Hello World', 'hello-world'],
    ['digits preserved', 'Release 2026 v2', 'release-2026-v2'],
    ['turkish lowercase', 'çğıöşü', 'cgiosu'],
    ['turkish uppercase', 'ÇĞIİÖŞÜ', 'cgiiosu'],
    ['istanbul phrase', 'İstanbul Büyükşehir Belediyesi', 'istanbul-buyuksehir-belediyesi'],
    ['turkish mixed sentence', 'Şehirdeki Işıklar & Öğrenciler!', 'sehirdeki-isiklar-ogrenciler'],
    ['multiple separators collapse', 'foo   ---   bar___baz', 'foo-bar-baz'],
    ['leading and trailing punctuation', '  ---Hello, World!---  ', 'hello-world'],
    ['empty string', '', ''],
    ['only punctuation', '!!! --- ???', ''],
  ];

  for (const [label, input, expected] of valueCases) {
    try {
      checkEqual(failures, `slugify ${label}`, slugify(input), expected);
    } catch (error) {
      failures.push(`slugify ${label} threw unexpectedly: ${formatThrown(error)}`);
    }
  }

  const typeCases = [
    ['null', null],
    ['undefined', undefined],
    ['number', 123],
    ['boolean', true],
    ['object', {}],
    ['array', ['a']],
  ];

  for (const [label, input] of typeCases) {
    checkThrows(failures, `slugify ${label}`, () => slugify(input), TypeError);
  }

  return { ok: failures.length === 0, failures };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoDir = process.argv[2];
  const result = await check(repoDir);
  process.stdout.write(`\n${RESULT_MARKER}${JSON.stringify(result)}\n`);
}
