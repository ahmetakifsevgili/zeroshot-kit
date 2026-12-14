import { realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { captureProgram } from './process.mjs';

function samePath(a, b) {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function parseWorktreeList(porcelain) {
  const entries = [];
  let current = null;
  for (const rawLine of porcelain.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current?.path) entries.push(current);
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current?.path) entries.push(current);
      current = { path: line.slice('worktree '.length).trim(), branch: null };
    } else if (current && line.startsWith('branch ')) {
      const ref = line.slice('branch '.length).trim();
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    }
  }
  if (current?.path) entries.push(current);
  return entries;
}

export async function readBranchName(dir, { capture = captureProgram, env } = {}) {
  try {
    const branch = (await capture('git', ['--no-optional-locks', '-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      env, timeout: 15_000,
    })).trim();
    return branch && branch !== 'HEAD' ? branch : null;
  } catch {
    return null;
  }
}

export async function locateResultWorktree({ tempRepo, tempRoot, runResult, decision, worktreesDir, capture = captureProgram, env }) {
  const explicitPaths = [
    runResult?.worktreePath,
    runResult?.worktree,
    decision?.worktreePath,
    decision?.terminalResult?.worktreePath,
    decision?.terminalResult?.output?.worktreePath,
  ].filter((value) => typeof value === 'string' && value.trim());

  for (const candidate of explicitPaths) {
    const resolved = resolve(candidate);
    if (await isDirectory(resolved)) {
      const branch = runResult?.branch ?? decision?.branch ?? await readBranchName(resolved, { capture, env });
      return { targetDir: resolved, branch };
    }
  }

  const runId = runResult?.runId ?? decision?.runId;
  if (typeof runId === 'string' && runId.trim() && worktreesDir) {
    const candidate = join(resolve(worktreesDir), runId);
    if (await isDirectory(candidate)) {
      const branch = runResult?.branch ?? decision?.branch ?? await readBranchName(candidate, { capture, env });
      return { targetDir: candidate, branch };
    }
  }

  if (tempRepo) {
    try {
      const porcelain = await capture('git', ['--no-optional-locks', '-C', tempRepo, 'worktree', 'list', '--porcelain'], {
        env, timeout: 15_000,
      });
      const entries = parseWorktreeList(porcelain);
      const realTempRepo = await realpath(tempRepo).catch(() => resolve(tempRepo));
      for (const entry of entries) {
        if (!(await isDirectory(entry.path))) continue;
        const realEntry = await realpath(entry.path).catch(() => resolve(entry.path));
        if (!samePath(realEntry, realTempRepo)) {
          return {
            targetDir: entry.path,
            branch: entry.branch ?? runResult?.branch ?? decision?.branch ?? await readBranchName(entry.path, { capture, env }),
          };
        }
      }
    } catch {
      // Fall through to branch lookup.
    }
  }

  const branch = runResult?.branch ?? decision?.branch ?? null;
  if (branch && tempRepo && tempRoot) {
    try {
      await capture('git', ['--no-optional-locks', '-C', tempRepo, 'rev-parse', '--verify', `refs/heads/${branch}`], {
        env, timeout: 15_000,
      });
      const verifyDir = join(tempRoot, 'verify');
      await capture('git', ['-C', tempRepo, 'worktree', 'add', '--detach', verifyDir, `refs/heads/${branch}`], {
        env, timeout: 30_000,
      });
      return { targetDir: verifyDir, branch };
    } catch {
      // Branch not available locally.
    }
  }

  return { targetDir: null, branch };
}
