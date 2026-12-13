import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const defaultTimeoutSec = 600;

export function validateTestCommand(command, label) {
  if (typeof command !== 'string' || !command.trim() || command.includes('\0')) {
    throw new Error(`${label} must be a nonempty command string`);
  }
}

export function testTimeoutMs(timeoutSec, label) {
  const timeoutMs = Math.round(timeoutSec * 1000);
  if (typeof timeoutSec !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error(`${label} must correspond to 1–2147483647 milliseconds`);
  }
  return timeoutMs;
}

export function parseTestGateArgs(args) {
  if (args.length === 0) return undefined;
  const options = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (flag !== '--command' && flag !== '--timeout') throw new Error(`Unknown test gate flag: ${flag}`);
    if (options.has(flag)) throw new Error(`Duplicate test gate flag: ${flag}`);
    if (typeof value !== 'string') throw new Error(`${flag} requires a string value`);
    options.set(flag, value);
  }
  if (!options.has('--command')) throw new Error('--timeout requires --command');
  const command = options.get('--command');
  validateTestCommand(command, '--command');
  const timeout = options.get('--timeout');
  const timeoutSec = timeout === undefined ? defaultTimeoutSec : Number(timeout);
  testTimeoutMs(timeoutSec, '--timeout');
  return { command, timeoutSec, source: 'cli' };
}

export function testGateArgs({ testCommand, testTimeout }) {
  if (testCommand === undefined && testTimeout === undefined) return [];
  const args = testCommand === undefined ? [] : ['--command', testCommand];
  if (testTimeout !== undefined) {
    if (typeof testTimeout !== 'string' && typeof testTimeout !== 'number') {
      throw new Error('--test-timeout must be a number of seconds');
    }
    args.push('--timeout', String(testTimeout));
  }
  parseTestGateArgs(args);
  return args;
}

async function readOptionalJson(cwd, file) {
  try {
    const text = await readFile(join(cwd, file), 'utf8');
    try {
      return { value: JSON.parse(text.replace(/^\uFEFF/, '')) };
    } catch {
      throw new Error('invalid JSON');
    }
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw new Error(`${file}: ${error.message}`);
  }
}

export async function resolveTestCommand(cwd) {
  const config = await readOptionalJson(cwd, 'zs-kit.json');
  if (config) {
    return {
      command: config.value?.testCommand,
      timeoutSec: config.value?.timeoutSec ?? defaultTimeoutSec,
      source: 'zs-kit.json',
    };
  }
  const script = (await readOptionalJson(cwd, 'package.json'))?.value?.scripts?.test;
  if (typeof script === 'string' && script.trim()) {
    return { command: 'npm test', timeoutSec: defaultTimeoutSec, source: 'package.json' };
  }
  return { source: 'none' };
}
