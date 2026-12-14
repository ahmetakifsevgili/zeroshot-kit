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
  const modulePath = resolve(join(repoDir, 'src', 'num.mjs'));
  const url = pathToFileURL(modulePath);
  url.searchParams.set('zs_accept', `${Date.now()}-${Math.random().toString(36).slice(2)}`);

  let mod;
  try {
    mod = await import(url.href);
  } catch (error) {
    return { ok: false, failures: [`import src/num.mjs failed: ${formatThrown(error)}`] };
  }

  if (typeof mod.add !== 'function') {
    failures.push('add is not exported as a function');
  } else {
    try {
      checkEqual(failures, 'add(2, 3)', mod.add(2, 3), 5);
      checkEqual(failures, 'add(-4, 4)', mod.add(-4, 4), 0);
      checkEqual(failures, 'add(0, 0)', mod.add(0, 0), 0);
    } catch (error) {
      failures.push(`add threw unexpectedly: ${formatThrown(error)}`);
    }
  }

  if (typeof mod.clamp !== 'function') {
    failures.push('clamp is not exported as a function');
    return { ok: false, failures };
  }

  const { clamp } = mod;

  const valueCases = [
    ['inside range positive', [5, 0, 10], 5],
    ['inside range negative', [-2, -5, 5], -2],
    ['inside range float', [1.5, 1, 2], 1.5],
    ['below min', [-3, 0, 10], 0],
    ['below negative min', [-10, -5, -1], -5],
    ['above max', [15, 0, 10], 10],
    ['above negative max', [0, -5, -1], -1],
    ['equal to min', [0, 0, 10], 0],
    ['equal to max', [10, 0, 10], 10],
    ['min === max (above)', [5, 3, 3], 3],
    ['min === max (equal)', [3, 3, 3], 3],
    ['min === max (below)', [1, 3, 3], 3],
  ];

  for (const [label, args, expected] of valueCases) {
    try {
      checkEqual(failures, `clamp ${label}`, clamp(...args), expected);
    } catch (error) {
      failures.push(`clamp ${label} threw unexpectedly: ${formatThrown(error)}`);
    }
  }

  const rangeCases = [
    ['min > max (positive)', [5, 10, 0]],
    ['min > max (negative)', [0, 1, -1]],
    ['min > max (both negative)', [-2, -1, -5]],
  ];
  for (const [label, args] of rangeCases) {
    checkThrows(failures, `clamp ${label}`, () => clamp(...args), RangeError);
  }

  const typeCases = [
    ['NaN value', [NaN, 0, 10]],
    ['NaN min', [5, NaN, 10]],
    ['NaN max', [5, 0, NaN]],
    ['Infinity value', [Infinity, 0, 10]],
    ['-Infinity value', [-Infinity, 0, 10]],
    ['Infinity min', [5, Infinity, 10]],
    ['-Infinity min', [5, -Infinity, 10]],
    ['Infinity max', [5, 0, Infinity]],
    ['-Infinity max', [5, 0, -Infinity]],
    ['string value', ['5', 0, 10]],
    ['string min', [5, '0', 10]],
    ['string max', [5, 0, '10']],
    ['null value', [null, 0, 10]],
    ['undefined value', [undefined, 0, 10]],
  ];
  for (const [label, args] of typeCases) {
    checkThrows(failures, `clamp ${label}`, () => clamp(...args), TypeError);
  }

  return { ok: failures.length === 0, failures };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoDir = process.argv[2];
  const result = await check(repoDir);
  process.stdout.write(`\n${RESULT_MARKER}${JSON.stringify(result)}\n`);
}
