import { lstat, mkdir, realpath, stat, symlink } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { redactDiagnostic } from './connections.mjs';
import {
  maxDiagnostic, maxScriptArgLength, maxScriptCommandItems, readOptionalJson, runShell, tail,
  testEnvNames, testEnvironment, testTimeoutMs, validateTestCommand,
} from './test-gate.mjs';

export const defaultSetupTimeoutSec = 900;
const setupProgramItems = 2; // ['node', '<path/to/bin/zs-setup.mjs>']

export function validateLinkDir(value, label = 'linkDirs entry') {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new Error(`${label} must be a nonempty relative path`);
  }
  if (isAbsolute(value) || /^[A-Za-z]:/.test(value) || value.startsWith('\\\\')) {
    throw new Error(`${label} must be relative: ${value}`);
  }
  const parts = value.split(/[\\/]+/).filter((part) => part && part !== '.');
  if (parts.length === 0 || parts.includes('..')) throw new Error(`${label} must stay inside the checkout: ${value}`);
  return parts.join('/');
}

function inside(base, path) {
  const rel = relative(base, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// Reads setupCommand/linkDirs from zs-kit.json. Call before the author runs and pin the result in argv.
export async function resolveSetupPlan(cwd) {
  const config = (await readOptionalJson(cwd, 'zs-kit.json'))?.value;
  const setupCommand = config?.setupCommand;
  if (setupCommand !== undefined) validateTestCommand(setupCommand, 'zs-kit.json setupCommand');
  const rawLinks = config?.linkDirs;
  if (rawLinks !== undefined && !Array.isArray(rawLinks)) throw new Error('zs-kit.json linkDirs must be a list of relative paths');
  const linkDirs = (rawLinks ?? []).map((entry) => validateLinkDir(entry, 'zs-kit.json linkDirs entry'));
  const timeoutSec = config?.setupTimeoutSec ?? defaultSetupTimeoutSec;
  testTimeoutMs(timeoutSec, 'zs-kit.json setupTimeoutSec');
  return { setupCommand, linkDirs, timeoutSec, testEnv: testEnvNames(config?.testEnv) };
}

// Argv after `node bin/zs-setup.mjs`; empty when there is nothing to set up (omit the setup node then).
export function setupArgs(plan, { sourceRoot }) {
  if (plan.setupCommand === undefined && plan.linkDirs.length === 0) return [];
  const args = [];
  if (plan.setupCommand !== undefined) args.push('--command', plan.setupCommand, '--timeout', String(plan.timeoutSec));
  for (const dir of plan.linkDirs) args.push('--link', dir);
  if (plan.linkDirs.length) args.push('--source-root', resolve(sourceRoot));
  if (plan.testEnv?.length) args.push('--env', plan.testEnv.join(','));
  parseSetupArgs(args);
  return args;
}

export function parseSetupArgs(args) {
  if (args.length > maxScriptCommandItems - setupProgramItems) {
    throw new Error(`setup argv exceeds runtime schema limit: ${args.length + setupProgramItems} items (max ${maxScriptCommandItems})`);
  }
  for (const arg of args) {
    if (typeof arg === 'string' && arg.length > maxScriptArgLength) {
      throw new Error(`setup argv item exceeds runtime schema maxLength (${maxScriptArgLength})`);
    }
  }
  const options = new Map();
  const linkDirs = [];
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (!['--command', '--timeout', '--link', '--source-root', '--env'].includes(flag)) {
      throw new Error(`Unknown setup flag: ${flag}`);
    }
    if (typeof value !== 'string') throw new Error(`${flag} requires a string value`);
    if (flag === '--link') {
      linkDirs.push(validateLinkDir(value, '--link'));
      continue;
    }
    if (options.has(flag)) throw new Error(`Duplicate setup flag: ${flag}`);
    options.set(flag, value);
  }
  const command = options.get('--command');
  if (command !== undefined) validateTestCommand(command, '--command');
  if (options.has('--timeout') && command === undefined) throw new Error('--timeout requires --command');
  const timeoutSec = command === undefined ? undefined
    : options.has('--timeout') ? Number(options.get('--timeout')) : defaultSetupTimeoutSec;
  if (timeoutSec !== undefined) testTimeoutMs(timeoutSec, '--timeout');
  const sourceRoot = options.get('--source-root');
  if (linkDirs.length && (sourceRoot === undefined || !isAbsolute(sourceRoot))) {
    throw new Error('--link requires an absolute --source-root');
  }
  const envList = options.get('--env');
  const env = envList === undefined ? [] : testEnvNames(envList.split(',').filter(Boolean), '--env');
  return { command, timeoutSec, linkDirs, sourceRoot, env };
}

async function assertParentsInside(targetReal, dir) {
  const parts = dir.split('/');
  let parent = targetReal;
  for (const segment of parts.slice(0, -1)) {
    parent = resolve(parent, segment);
    const info = await lstat(parent).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!info) break;
    const parentReal = await realpath(parent).catch(() => {
      throw new Error(`link target parent escapes the worktree: ${dir}`);
    });
    if (!inside(targetReal, parentReal)) {
      throw new Error(`link target parent escapes the worktree: ${dir}`);
    }
    if (!info.isDirectory() && !info.isSymbolicLink()) {
      throw new Error(`link target parent is not a directory: ${dir}`);
    }
  }
}

// Links each directory from the source checkout into the worktree (Windows junction, symlink elsewhere).
export async function linkDirectories({ sourceRoot, targetRoot, linkDirs, link = symlink }) {
  const sourceReal = await realpath(sourceRoot);
  const targetReal = await realpath(resolve(targetRoot));
  if (targetReal === sourceReal) return [];
  const linked = [];
  for (const entry of linkDirs) {
    const dir = validateLinkDir(entry);
    const real = await realpath(resolve(sourceReal, dir)).catch(() => {
      throw new Error(`link source does not exist in the source checkout: ${dir}`);
    });
    if (!inside(sourceReal, real)) throw new Error(`link source escapes the source checkout: ${dir}`);
    if (!(await stat(real)).isDirectory()) throw new Error(`link source is not a directory: ${dir}`);
    await assertParentsInside(targetReal, dir);
    const target = resolve(targetReal, dir);
    if (!inside(targetReal, target)) throw new Error(`link target escapes the worktree: ${dir}`);
    const existing = await lstat(target).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (existing) {
      if (existing.isSymbolicLink() && await realpath(target).catch(() => null) === real) continue;
      throw new Error(`link target already exists: ${dir}`);
    }
    await mkdir(dirname(target), { recursive: true });
    const parentReal = await realpath(dirname(target));
    if (parentReal !== targetReal && !inside(targetReal, parentReal)) {
      throw new Error(`link target parent escapes the worktree: ${dir}`);
    }
    await link(real, target, 'junction');
    linked.push(dir);
  }
  return linked;
}

export async function runSetup({ command, timeoutSec, linkDirs, sourceRoot, env, targetRoot = '.', environment = process.env }) {
  const linked = linkDirs.length ? await linkDirectories({ sourceRoot, targetRoot, linkDirs }) : [];
  const notes = linked.length ? `linked: ${linked.join(', ')}` : '';
  if (command === undefined) return { ok: true, message: `[setup] ${notes || 'nothing to do'}` };
  const { code, signal, timedOut, output } = await runShell(command, testTimeoutMs(timeoutSec, '--timeout'), {
    env: testEnvironment(environment, env), cwd: resolve(targetRoot),
    redact: (text) => redactDiagnostic(text, environment),
  });
  const status = `exit code: ${code ?? 'unavailable'}${signal ? ` (${signal})` : ''}${timedOut ? `, timed out after ${timeoutSec}s` : ''}`;
  const header = `[setup] ${tail(redactDiagnostic(command, environment), 1500)} | ${status}${notes ? ` | ${notes}` : ''}`;
  const safeOutput = redactDiagnostic(output, environment);
  return {
    ok: !timedOut && code === 0,
    message: safeOutput ? `${header}\n${tail(safeOutput, maxDiagnostic - header.length - 1)}` : header,
  };
}
