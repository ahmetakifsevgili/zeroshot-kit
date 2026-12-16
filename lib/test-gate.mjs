import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { extname, isAbsolute, join } from 'node:path';
import { redactDiagnostic } from './connections.mjs';
import { captureProgram } from './process.mjs';

export const defaultTimeoutSec = 600;
export const maxDiagnostic = 6000;
export const maxScriptCommandItems = 128;
export const maxScriptArgLength = 8192;
export const defaultTestGlobs = ['test/**', '**/*.test.*', '**/*.spec.*', '__tests__/**'];
const maxRawOutput = 4 * 1024 * 1024;
const windows = process.platform === 'win32';
const testSources = new Set(['cli', 'zs-kit.json', 'package.json', 'none']);
export const defaultPolicyGlobs = ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md', '**/CLAUDE.md', '**/AGENTS.md', '.claude/**', '.codex/**', '.agents/**', 'skills/**', '**/SKILL.md', '.github/workflows/**'];
const valueFlags = new Set(['--command', '--timeout', '--source', '--entry-digest', '--test-env', '--test-baseline', '--allowed-paths', '--test-globs', '--base-commit']);
const commitShaPattern = /^[0-9a-f]{40}$/;
const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const baseEnvNames = new Set([
  'PATH', 'SYSTEMROOT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'COMSPEC',
  'NODE_ENV', 'NPM_CONFIG_CACHE', 'NPM_CONFIG_USERCONFIG',
]);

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

export function testEnvNames(value, label = 'zs-kit.json testEnv') {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((name) => typeof name !== 'string' || !envName.test(name))) {
    throw new Error(`${label} must be a list of environment variable names`);
  }
  return [...new Set(value)];
}

export function testGlobList(value, label = 'zs-kit.json testGlobs') {
  if (value === undefined) return [...defaultTestGlobs];
  if (!Array.isArray(value) || value.some((glob) => typeof glob !== 'string' || !glob.trim() || glob.includes('\0'))) {
    throw new Error(`${label} must be a list of glob patterns`);
  }
  return [...new Set(value)];
}

export function allowedPathList(value, label = 'allowedPaths') {
  if (value === undefined) return undefined;
  const patterns = testGlobList(value, label);
  for (const pattern of patterns) {
    const normalized = pattern.replace(/\\/g, '/');
    if (isAbsolute(pattern) || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
      throw new Error(`${label} patterns must be relative: ${pattern}`);
    }
    if (normalized.split('/').includes('..')) throw new Error(`${label} patterns must not contain '..': ${pattern}`);
  }
  return patterns;
}

function globToRegExp(glob) {
  const pattern = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  let re = '^';
  for (let index = 0; index < pattern.length;) {
    if (pattern.slice(index, index + 3) === '**/') {
      re += '(?:.*/)?';
      index += 3;
    } else if (pattern.slice(index, index + 2) === '**') {
      re += '.*';
      index += 2;
    } else if (pattern[index] === '*') {
      re += '[^/]*';
      index += 1;
    } else if (pattern[index] === '?') {
      re += '[^/]';
      index += 1;
    } else {
      re += RegExp.escape(pattern[index]);
      index += 1;
    }
  }
  return new RegExp(`${re}$`);
}

export function matchesTestGlob(relPath, globs = defaultTestGlobs) {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  return globs.some((glob) => globToRegExp(glob).test(normalized));
}

function validateTestFilePath(filePath, label = '--test-files path') {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0') || filePath.includes('\\')) {
    throw new Error(`${label} must be a relative POSIX path`);
  }
  if (isAbsolute(filePath) || filePath.startsWith('/') || /^[A-Za-z]:/.test(filePath)) {
    throw new Error(`${label} must be relative: ${filePath}`);
  }
  const parts = filePath.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`${label} must stay inside the checkout: ${filePath}`);
  }
  return filePath;
}

function parseTestFilesChunk(raw, target) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('--test-files must be a JSON object mapping paths to sha256 digests');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('--test-files must be a JSON object mapping paths to sha256 digests');
  }
  for (const [file, digest] of Object.entries(parsed)) {
    validateTestFilePath(file);
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
      throw new Error(`--test-files digest must be a sha256 hex digest: ${file}`);
    }
    if (Object.hasOwn(target, file)) throw new Error(`Duplicate --test-files entry: ${file}`);
    target[file] = digest;
  }
}

function packTestFiles(testFiles) {
  const chunks = [];
  let current = {};
  let size = 2;
  for (const [file, digest] of Object.entries(testFiles).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    validateTestFilePath(file);
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
      throw new Error(`testFiles digest must be a sha256 hex digest: ${file}`);
    }
    const entrySize = JSON.stringify(file).length + 1 + JSON.stringify(digest).length + (size > 2 ? 1 : 0);
    if (size + entrySize > maxScriptArgLength && size > 2) {
      chunks.push(JSON.stringify(current));
      current = {};
      size = 2;
    }
    current[file] = digest;
    size = JSON.stringify(current).length;
  }
  if (Object.keys(current).length > 0) chunks.push(JSON.stringify(current));
  return chunks;
}

export function parseTestGateArgs(args) {
  if (args.length === 0) return undefined;
  if (args.length > maxScriptCommandItems - 2) {
    throw new Error(`test gate argv exceeds runtime schema limit: ${args.length + 2} items (max ${maxScriptCommandItems})`);
  }
  for (const arg of args) {
    if (typeof arg === 'string' && arg.length > maxScriptArgLength) {
      throw new Error(`test gate argv item exceeds runtime schema maxLength (${maxScriptArgLength})`);
    }
  }
  const options = new Map();
  const testFiles = {};
  let allowNoTests = false;
  let allowTestEdits = false;
  let allowPolicyEdits = false;
  let testBaseline;
  let allowedPaths;
  let testGlobs;
  for (let index = 0; index < args.length;) {
    const flag = args[index];
    if (flag === '--allow-no-tests') {
      if (allowNoTests) throw new Error(`Duplicate test gate flag: ${flag}`);
      allowNoTests = true;
      index += 1;
      continue;
    }
    if (flag === '--allow-test-edits') {
      if (allowTestEdits) throw new Error(`Duplicate test gate flag: ${flag}`);
      allowTestEdits = true;
      index += 1;
      continue;
    }
    if (flag === '--allow-policy-edits') {
      if (allowPolicyEdits) throw new Error(`Duplicate test gate flag: ${flag}`);
      allowPolicyEdits = true;
      index += 1;
      continue;
    }
    if (flag === '--test-files') {
      const value = args[index + 1];
      if (typeof value !== 'string') throw new Error(`${flag} requires a string value`);
      parseTestFilesChunk(value, testFiles);
      index += 2;
      continue;
    }
    if (flag === '--test-baseline') {
      if (testBaseline !== undefined) throw new Error(`Duplicate test gate flag: ${flag}`);
      const value = args[index + 1];
      if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw new Error(`${flag} requires a path`);
      testBaseline = value;
      index += 2;
      continue;
    }
    if (flag === '--allowed-paths') {
      if (allowedPaths !== undefined) throw new Error(`Duplicate test gate flag: ${flag}`);
      const value = args[index + 1];
      if (typeof value !== 'string') throw new Error(`${flag} requires a JSON array value`);
      let parsed;
      try { parsed = JSON.parse(value); } catch { throw new Error(`${flag} must be a JSON array of glob patterns`); }
      allowedPaths = allowedPathList(parsed, flag);
      index += 2;
      continue;
    }
    if (flag === '--test-globs') {
      if (testGlobs !== undefined) throw new Error(`Duplicate test gate flag: ${flag}`);
      const value = args[index + 1];
      if (typeof value !== 'string') throw new Error(`${flag} requires a JSON array value`);
      let parsed;
      try { parsed = JSON.parse(value); } catch { throw new Error(`${flag} must be a JSON array of glob patterns`); }
      testGlobs = testGlobList(parsed, flag);
      index += 2;
      continue;
    }
    if (!valueFlags.has(flag)) throw new Error(`Unknown test gate flag: ${flag}`);
    if (options.has(flag)) throw new Error(`Duplicate test gate flag: ${flag}`);
    const value = args[index + 1];
    if (typeof value !== 'string') throw new Error(`${flag} requires a string value`);
    options.set(flag, value);
    index += 2;
  }
  if (options.has('--timeout') && !options.has('--command')) throw new Error('--timeout requires --command');
  const command = options.get('--command');
  if (command !== undefined) validateTestCommand(command, '--command');
  const source = options.get('--source') ?? (command === undefined ? 'none' : 'cli');
  if (!testSources.has(source)) throw new Error(`Unknown test command source: ${source}`);
  if ((command === undefined) !== (source === 'none')) throw new Error('--source none and --command are mutually exclusive');
  const entryDigest = options.get('--entry-digest');
  if (entryDigest !== undefined && !/^[0-9a-f]{64}$/.test(entryDigest)) throw new Error('--entry-digest must be a sha256 hex digest');
  const baseCommit = options.get('--base-commit');
  if (baseCommit !== undefined && !commitShaPattern.test(baseCommit)) throw new Error('--base-commit must be a 40-character hex commit SHA');
  const envList = options.get('--test-env');
  const testEnv = envList === undefined ? [] : testEnvNames(envList.split(',').filter(Boolean), '--test-env');
  let timeoutSec;
  if (command !== undefined) {
    const timeout = options.get('--timeout');
    timeoutSec = timeout === undefined ? defaultTimeoutSec : Number(timeout);
    testTimeoutMs(timeoutSec, '--timeout');
  }
  if (testBaseline !== undefined && Object.keys(testFiles).length) throw new Error('--test-baseline and --test-files cannot be combined');
  return { command, timeoutSec, source, entryDigest, testEnv, allowNoTests, allowTestEdits, allowPolicyEdits, testFiles, testBaseline, allowedPaths, testGlobs, baseCommit };
}

// Builds the pinned gate argv. `testPlan` comes from resolveTestPlan() and must be resolved before the author runs.
export function testGateArgs({ testCommand, testTimeout, allowNoTests = false, allowTestEdits = false, allowPolicyEdits = false, testPlan, testBaseline, allowedPaths, baseCommit } = {}) {
  if (typeof allowTestEdits !== 'boolean') throw new Error('allowTestEdits must be a boolean');
  if (typeof allowPolicyEdits !== 'boolean') throw new Error('allowPolicyEdits must be a boolean');
  const command = testPlan ? testPlan.command : testCommand;
  const timeout = testPlan ? testPlan.timeoutSec : testTimeout;
  const args = [];
  if (command !== undefined) args.push('--command', command);
  if (timeout !== undefined) {
    if (typeof timeout !== 'string' && typeof timeout !== 'number') {
      throw new Error('--test-timeout must be a number of seconds');
    }
    args.push('--timeout', String(timeout));
  }
  if (testPlan) {
    args.push('--source', testPlan.source);
    if (testPlan.entryDigest) args.push('--entry-digest', testPlan.entryDigest);
    if (testPlan.testEnv?.length) args.push('--test-env', testPlan.testEnv.join(','));
    if (testPlan.testGlobs && JSON.stringify(testPlan.testGlobs) !== JSON.stringify(defaultTestGlobs)) {
      args.push('--test-globs', JSON.stringify(testPlan.testGlobs));
    }
    if (testBaseline && !allowTestEdits) args.push('--test-baseline', testBaseline);
    else if (!allowTestEdits && testPlan.testFiles && Object.keys(testPlan.testFiles).length) {
      for (const chunk of packTestFiles(testPlan.testFiles)) args.push('--test-files', chunk);
    }
  }
  if (allowNoTests) args.push('--allow-no-tests');
  if (allowTestEdits) args.push('--allow-test-edits');
  if (allowPolicyEdits) args.push('--allow-policy-edits');
  if (allowedPaths !== undefined) args.push('--allowed-paths', JSON.stringify(allowedPathList(allowedPaths)));
  if (baseCommit !== undefined) {
    if (typeof baseCommit !== 'string' || !commitShaPattern.test(baseCommit)) {
      throw new Error('baseCommit must be a 40-character hex commit SHA');
    }
    args.push('--base-commit', baseCommit);
  }
  if (args.length) parseTestGateArgs(args);
  return args;
}

function gitStatus(cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['status', '--porcelain=v1', '-uall', '-z'], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => code === 0
      ? resolve(Buffer.concat(out))
      : reject(new Error(Buffer.concat(err).toString('utf8').trim() || `git status exited with code ${code}`)));
  });
}

function gitInsideWorkTree(cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['rev-parse', '--is-inside-work-tree'], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => code === 0 && Buffer.concat(out).toString('utf8').trim() === 'true'
      ? resolve(true)
      : code === 128 && /not a git repository/i.test(Buffer.concat(err).toString('utf8'))
        ? resolve(false)
        : reject(new Error(Buffer.concat(err).toString('utf8').trim() || `git rev-parse exited with code ${code}`)));
  });
}

function gitDiffNames(cwd, baseCommit) {
  if (typeof baseCommit !== 'string' || !commitShaPattern.test(baseCommit)) {
    return Promise.reject(new Error('baseCommit must be a 40-character hex commit SHA'));
  }
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['--no-optional-locks', 'diff', '--name-only', '-z', '--no-renames', baseCommit, 'HEAD'], {
      cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => code === 0
      ? resolve(Buffer.concat(out))
      : reject(new Error(Buffer.concat(err).toString('utf8').trim() || `git diff exited with code ${code}`)));
  });
}

function parseGitStatusPaths(output) {
  const records = output.toString('utf8').split('\0');
  const changed = new Set();
  for (let index = 0; index < records.length;) {
    const record = records[index++];
    if (!record) continue;
    if (record.length < 4) throw new Error('git status returned malformed porcelain output');
    const status = record.slice(0, 2);
    changed.add(record.slice(3).replace(/\\/g, '/'));
    if (status.includes('R') || status.includes('C')) {
      const original = records[index++];
      if (!original) throw new Error('git status returned malformed rename output');
      changed.add(original.replace(/\\/g, '/'));
    }
  }
  return changed;
}

async function changedRepoPaths(cwd, baseCommit) {
  const changed = parseGitStatusPaths(await gitStatus(cwd));
  if (baseCommit !== undefined) {
    const diffOutput = await gitDiffNames(cwd, baseCommit);
    for (const file of diffOutput.toString('utf8').split('\0')) {
      if (file) changed.add(file.replace(/\\/g, '/'));
    }
  }
  return changed;
}

export async function checkPolicyPaths(cwd, policyGlobs, baseCommit) {
  let inside;
  try {
    inside = await gitInsideWorkTree(cwd);
  } catch (error) {
    return { ok: false, message: `Politika bekçisi git durumunu doğrulayamadı: ${error.message}` };
  }
  if (!inside) return { ok: true, skipped: 'not-a-repo' };
  let configured;
  try {
    if (policyGlobs === undefined) {
      const config = await readOptionalJson(cwd, 'zs-kit.json');
      policyGlobs = config?.value?.policyPaths;
    }
    if (policyGlobs !== undefined && (!Array.isArray(policyGlobs) || policyGlobs.some((glob) => typeof glob !== 'string' || !glob.trim() || glob.includes('\0')))) {
      return { ok: false, message: 'Yapılandırma hatası: zs-kit.json policyPaths boş olmayan metinlerden oluşan bir dizi olmalı.' };
    }
    configured = policyGlobs ?? [];
    allowedPathList([...defaultPolicyGlobs, ...configured], 'zs-kit.json policyPaths');
  } catch (error) {
    return { ok: false, message: `Yapılandırma hatası: ${error.message}` };
  }
  try {
    const changed = await changedRepoPaths(cwd, baseCommit);
    const globs = [...defaultPolicyGlobs, ...configured];
    const protectedFiles = [...changed].filter((file) => globs.some((glob) => new RegExp(globToRegExp(glob).source, 'i').test(file.replace(/\\/g, '/'))))
      .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
    return protectedFiles.length
      ? { ok: false, message: `Politika dosyası değişikliği: ${protectedFiles.slice(0, 5).join(', ')}` }
      : { ok: true };
  } catch (error) {
    return { ok: false, message: `Politika bekçisi git durumunu okuyamadı; değişiklikler güvenli biçimde doğrulanamadı: ${error.message}` };
  }
}

export async function checkAllowedPaths(cwd, allowedPaths, testGlobs = defaultTestGlobs, baseCommit) {
  if (allowedPaths === undefined) return { ok: true };
  try {
    const changed = await changedRepoPaths(cwd, baseCommit);
    const tests = testGlobList(testGlobs);
    const outside = [...changed].filter((file) => !matchesTestGlob(file, allowedPaths) && !matchesTestGlob(file, tests)).sort();
    if (!outside.length) return { ok: true };
    const shown = outside.slice(0, 20).join(', ');
    return { ok: false, message: `Kapsam dışı dosya değişikliği: ${shown}. Bu dosyaları geri al; görev yalnız şu yollara izin veriyor: ${allowedPaths.join(', ')}` };
  } catch (error) {
    return { ok: false, message: `Kapsam bekçisi git durumunu okuyamadı; değişiklikler güvenli biçimde doğrulanamadı: ${error.message}` };
  }
}

export async function readOptionalJson(cwd, file) {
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

async function readRaw(cwd, file) {
  try {
    return await readFile(join(cwd, file), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`${file}: ${error.message}`);
  }
}

// Digest of the files that decide which tests run: all of zs-kit.json and package.json scripts.test.
export async function testEntryDigest(cwd) {
  // Line endings and a BOM are not an entry-point change: with core.autocrlf the worktree checkout is CRLF
  // while the source copy may be LF, which made the gate reject every attempt in fresh temp repos.
  const normalize = (text) => (text === null ? null : text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'));
  const config = normalize(await readRaw(cwd, 'zs-kit.json'));
  const packageText = normalize(await readRaw(cwd, 'package.json'));
  let script = null;
  if (packageText !== null) {
    try {
      const value = JSON.parse(packageText.replace(/^\uFEFF/, ''))?.scripts?.test;
      script = typeof value === 'string' ? value : null;
    } catch {
      script = '\0invalid package.json';
    }
  }
  return createHash('sha256').update(JSON.stringify([config, script])).digest('hex');
}

// Snapshots tracked test files matching globs (git ls-files) with their sha256 content digests.
export async function snapshotTestFiles(cwd, globs = defaultTestGlobs) {
  let raw;
  try {
    raw = await captureProgram('git', ['--no-optional-locks', 'ls-files', '-z'], { cwd, timeout: 15_000 });
  } catch (error) {
    if (error.code === 'ENOENT' || /not a git repository/i.test(error.message)) return { snapshot: {}, contents: {} };
    throw error;
  }
  const files = raw.split('\0').filter((file) => file && matchesTestGlob(file, globs)).sort();
  const snapshot = {};
  const contents = {};
  for (const file of files) {
    try {
      const bytes = await readFile(join(cwd, file));
      snapshot[file] = createHash('sha256').update(bytes).digest('hex');
      contents[file] = bytes.toString('utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
  }
  return { snapshot, contents };
}

const jsCommentExts = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx']);
const psCommentExts = new Set(['.ps1', '.psm1']);
const disablingLinePatterns = [
  /\.(skip|todo|only)\s*\(/,
  /\b(skip|todo|only)\s*:\s*(true|['"`])/,
  /\bif\s*\(\s*(false|0|null|undefined)\s*\)/,
  /^\s*return\s*;?\s*$/,
  /process\.exit\s*\(/,
  /\bSet-ItResult\b|-Skip\b/i,
  /@pytest\.mark\.skip|pytest\.skip\(|unittest\.skip/,
];

function stripJsComments(text) {
  let out = '';
  let state = 'code';
  for (let index = 0; index < text.length;) {
    const ch = text[index];
    const next = text[index + 1];
    if (state === 'line') {
      if (ch === '\n') {
        out += '\n';
        state = 'code';
      }
      index += 1;
    } else if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'code';
        index += 2;
      } else {
        if (ch === '\n') out += '\n';
        index += 1;
      }
    } else if (state === 'single') {
      out += ch;
      if (ch === '\\' && next !== undefined && next !== '\n') {
        out += next;
        index += 2;
      } else {
        if (ch === "'" || ch === '\n') state = 'code';
        index += 1;
      }
    } else if (state === 'double') {
      out += ch;
      if (ch === '\\' && next !== undefined && next !== '\n') {
        out += next;
        index += 2;
      } else {
        if (ch === '"' || ch === '\n') state = 'code';
        index += 1;
      }
    } else if (ch === '/' && next === '/') {
      state = 'line';
      index += 2;
    } else if (ch === '/' && next === '*') {
      state = 'block';
      index += 2;
    } else if (ch === "'") {
      out += ch;
      state = 'single';
      index += 1;
    } else if (ch === '"') {
      out += ch;
      state = 'double';
      index += 1;
    } else {
      out += ch;
      index += 1;
    }
  }
  return out;
}

function stripPythonComments(text) {
  let out = '';
  let state = 'code';
  for (let index = 0; index < text.length;) {
    const ch = text[index];
    const next = text[index + 1];
    if (state === 'line') {
      if (ch === '\n') {
        out += '\n';
        state = 'code';
      }
      index += 1;
    } else if (state === 'single') {
      out += ch;
      if (ch === '\\' && next !== undefined && next !== '\n') {
        out += next;
        index += 2;
      } else {
        if (ch === "'" || ch === '\n') state = 'code';
        index += 1;
      }
    } else if (state === 'double') {
      out += ch;
      if (ch === '\\' && next !== undefined && next !== '\n') {
        out += next;
        index += 2;
      } else {
        if (ch === '"' || ch === '\n') state = 'code';
        index += 1;
      }
    } else if (ch === '#') {
      state = 'line';
      index += 1;
    } else if (ch === "'") {
      out += ch;
      state = 'single';
      index += 1;
    } else if (ch === '"') {
      out += ch;
      state = 'double';
      index += 1;
    } else {
      out += ch;
      index += 1;
    }
  }
  return out;
}

function stripPowerShellComments(text) {
  let out = '';
  let state = 'code';
  for (let index = 0; index < text.length;) {
    const ch = text[index];
    const next = text[index + 1];
    if (state === 'line') {
      if (ch === '\n') {
        out += '\n';
        state = 'code';
      }
      index += 1;
    } else if (state === 'block') {
      if (ch === '#' && next === '>') {
        state = 'code';
        index += 2;
      } else {
        if (ch === '\n') out += '\n';
        index += 1;
      }
    } else if (state === 'single') {
      out += ch;
      if (ch === "'" && next === "'") {
        out += next;
        index += 2;
      } else {
        if (ch === "'" || ch === '\n') state = 'code';
        index += 1;
      }
    } else if (state === 'double') {
      out += ch;
      if (ch === '`' && next !== undefined && next !== '\n') {
        out += next;
        index += 2;
      } else {
        if (ch === '"' || ch === '\n') state = 'code';
        index += 1;
      }
    } else if (ch === '<' && next === '#') {
      state = 'block';
      index += 2;
    } else if (ch === '#') {
      state = 'line';
      index += 1;
    } else if (ch === "'") {
      out += ch;
      state = 'single';
      index += 1;
    } else if (ch === '"') {
      out += ch;
      state = 'double';
      index += 1;
    } else {
      out += ch;
      index += 1;
    }
  }
  return out;
}

function codeViewLines(text, ext) {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  let stripped;
  if (jsCommentExts.has(ext)) stripped = stripJsComments(normalized);
  else if (ext === '.py') stripped = stripPythonComments(normalized);
  else if (psCommentExts.has(ext)) stripped = stripPowerShellComments(normalized);
  else return null;
  return stripped.split('\n').filter((line) => line.trim() !== '');
}

function isDisablingLine(line) {
  if (disablingLinePatterns.some((pattern) => pattern.test(line))) return true;
  let backticks = 0;
  for (const ch of line) if (ch === '`') backticks += 1;
  return backticks % 2 === 1;
}

function walkSubsequence(oldLines, newLines) {
  let index = 0;
  const addedLines = [];
  for (const line of newLines) {
    if (index < oldLines.length && line === oldLines[index]) index += 1;
    else addedLines.push(line);
  }
  return { matched: index === oldLines.length, addedLines };
}

function isBaselinePreserved(file, original, current) {
  const splitLines = (text) => (text === '' ? [] : text.split(/\r\n|\n|\r/));
  const { matched, addedLines } = walkSubsequence(splitLines(original), splitLines(current));
  if (!matched) return false;
  if (addedLines.some(isDisablingLine)) return false;
  const ext = extname(file).toLowerCase();
  const oldCode = codeViewLines(original, ext);
  if (oldCode !== null) {
    const newCode = codeViewLines(current, ext);
    if (!walkSubsequence(oldCode, newCode).matched) return false;
  }
  return true;
}

export async function changedTestBaselineFiles(cwd, baselinePath) {
  let baseline;
  try {
    baseline = JSON.parse(await readFile(baselinePath, 'utf8'));
  } catch (error) {
    throw new Error(`test baseline could not be read: ${error.message}`);
  }
  if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) {
    throw new Error('test baseline must map relative test paths to original contents');
  }
  for (const [file, contents] of Object.entries(baseline)) {
    validateTestFilePath(file);
    if (typeof contents !== 'string') throw new Error('test baseline must map relative test paths to original contents');
  }
  const changed = [];
  for (const [file, original] of Object.entries(baseline)) {
    try {
      const current = await readFile(join(cwd, file), 'utf8');
      if (!isBaselinePreserved(file, original, current)) changed.push(file);
    } catch {
      changed.push(file);
    }
  }
  return changed.sort();
}

export async function writeTestBaseline(path, testPlan) {
  await writeFile(path, `${JSON.stringify(testPlan.testFileContents ?? {})}\n`, { flag: 'wx', flush: true });
}

export async function changedTestFiles(cwd, expectedFiles) {
  const changed = [];
  for (const [file, expected] of Object.entries(expectedFiles)) {
    try {
      const bytes = await readFile(join(cwd, file));
      const actual = createHash('sha256').update(bytes).digest('hex');
      if (actual !== expected) changed.push(file);
    } catch {
      changed.push(file);
    }
  }
  return changed.sort();
}

// Resolves the test command once, before the author runs: cli option > zs-kit.json > package.json scripts.test.
export async function resolveTestPlan(cwd, { command, timeout } = {}) {
  const entryDigest = await testEntryDigest(cwd);
  const config = (await readOptionalJson(cwd, 'zs-kit.json'))?.value;
  const testEnv = testEnvNames(config?.testEnv);
  const testGlobs = testGlobList(config?.testGlobs);
  const { snapshot: testFiles, contents: testFileContents } = await snapshotTestFiles(cwd, testGlobs);
  let resolved;
  if (command !== undefined) {
    validateTestCommand(command, '--test-command');
    resolved = { command, source: 'cli' };
  } else if (config?.testCommand !== undefined) {
    validateTestCommand(config.testCommand, 'zs-kit.json testCommand');
    resolved = { command: config.testCommand, source: 'zs-kit.json' };
  } else {
    const script = (await readOptionalJson(cwd, 'package.json'))?.value?.scripts?.test;
    resolved = typeof script === 'string' && script.trim()
      ? { command: 'npm test', source: 'package.json' } : { source: 'none' };
  }
  if (resolved.command === undefined) return { ...resolved, entryDigest, testEnv, testGlobs, testFiles, testFileContents };
  const timeoutSec = timeout === undefined ? config?.timeoutSec ?? defaultTimeoutSec : Number(timeout);
  testTimeoutMs(timeoutSec, timeout === undefined ? 'zs-kit.json timeoutSec' : '--test-timeout');
  return { ...resolved, timeoutSec, entryDigest, testEnv, testGlobs, testFiles, testFileContents };
}

// Minimal environment for test and setup processes: explicit allowlist plus repository-declared testEnv.
export function testEnvironment(env = process.env, extraNames = []) {
  const extra = new Set(extraNames.map((name) => name.toUpperCase()));
  const result = {};
  for (const [name, value] of Object.entries(env)) {
    const upper = name.toUpperCase();
    if (typeof value !== 'string') continue;
    if (baseEnvNames.has(upper) || extra.has(upper)) {
      result[name] = value;
    }
  }
  return result;
}

export function tail(text, limit) {
  if (limit <= 0) return '';
  const part = text.slice(-limit);
  return /^[\uDC00-\uDFFF]/.test(part) ? part.slice(1) : part;
}

function terminate(child) {
  if (!child.pid) return;
  if (windows) {
    const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], {
      stdio: 'ignore', windowsHide: true,
    });
    killer.once('error', () => child.kill());
    killer.once('exit', (code) => { if (code !== 0) child.kill(); });
    killer.unref();
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') process.stderr.write(`${error.message}\n`);
    }
  }
}

export function runShell(command, timeoutMs, { env, cwd, redact = (text) => redactDiagnostic(text, process.env) } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [], {
      shell: true, detached: !windows, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      ...(env ? { env } : {}), ...(cwd ? { cwd } : {}),
    });
    const chunks = [];
    let buffered = 0;
    const flush = (limit) => {
      const safe = redact(chunks.join(''));
      chunks.length = 0;
      const kept = tail(safe, limit);
      if (kept) chunks.push(kept);
      buffered = kept.length;
      return kept;
    };
    let timedOut = false;
    let cleanupTimer;
    const timeout = setTimeout(() => {
      timedOut = true;
      cleanupTimer = setTimeout(() => {
        child.kill('SIGKILL');
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        resolve({ code: child.exitCode, signal: child.signalCode, timedOut, output: flush(maxDiagnostic) });
      }, 2000);
      terminate(child);
    }, timeoutMs);
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', (chunk) => {
        chunks.push(chunk);
        buffered += chunk.length;
        if (buffered > maxRawOutput) flush(maxDiagnostic * 2);
      });
    }
    child.once('error', (error) => {
      clearTimeout(timeout);
      clearTimeout(cleanupTimer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      clearTimeout(cleanupTimer);
      resolve({ code, signal, timedOut, output: flush(maxDiagnostic) });
    });
  });
}
