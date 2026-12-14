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
    failures.push(`${label}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

function checkThrows(failures, label, fn, ErrorType = Error) {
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
  const modulePath = resolve(join(repoDir, 'src', 'duration.mjs'));
  const url = pathToFileURL(modulePath);
  url.searchParams.set('zs_golden', `${Date.now()}-${Math.random().toString(36).slice(2)}`);

  let mod;
  try {
    mod = await import(url.href);
  } catch (error) {
    return { ok: false, failures: [`import src/duration.mjs failed: ${formatThrown(error)}`] };
  }

  if (typeof mod.parseDuration !== 'function') {
    failures.push('parseDuration is not exported as a function');
    return { ok: false, failures };
  }

  const { parseDuration } = mod;

  const validCases = [
    ['2h', '2h', 7200],
    ['45m', '45m', 2700],
    ['1h30m', '1h30m', 5400],
    ['90s', '90s', 90],
    ['1h0m30s', '1h0m30s', 3630],
    ['2m15s', '2m15s', 135],
    ['0s', '0s', 0],
    ['trimmed 1h30m', '  1h30m  ', 5400],
  ];

  for (const [label, input, expected] of validCases) {
    try {
      checkEqual(failures, `parseDuration(${JSON.stringify(input)}) [${label}]`, parseDuration(input), expected);
    } catch (error) {
      failures.push(`parseDuration(${JSON.stringify(input)}) threw unexpectedly: ${formatThrown(error)}`);
    }
  }

  const invalidStrings = [
    ['empty', ''],
    ['whitespace only', '   '],
    ['plain text', 'abc'],
    ['unitless number', '120'],
    ['negative', '-5m'],
    ['trailing garbage', '2hfoo'],
    ['duplicate hours', '1h2h'],
    ['out of order', '30m1h'],
    ['decimal value', '1.5h'],
  ];

  for (const [label, input] of invalidStrings) {
    checkThrows(failures, `parseDuration invalid ${label}`, () => parseDuration(input), Error);
  }

  const nonStrings = [
    ['null', null],
    ['undefined', undefined],
    ['number', 60],
    ['object', {}],
  ];

  for (const [label, input] of nonStrings) {
    checkThrows(failures, `parseDuration non-string ${label}`, () => parseDuration(input), TypeError);
  }

  return { ok: failures.length === 0, failures };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoDir = process.argv[2];
  const result = await check(repoDir);
  process.stdout.write(`\n${RESULT_MARKER}${JSON.stringify(result)}\n`);
}
