import { lstat, readdir, rmdir, unlink } from 'node:fs/promises';
import { join, relative } from 'node:path';

// Removes every symlink and junction inside a worktree before the worktree itself is removed.
//
// Why: linkDirectories() puts Windows junctions into worktrees that point at live folders of the
// source checkout (for example .venv or node_modules). A recursive delete that walks into a junction
// (`git worktree remove --force`, rimraf-style cleanup) can empty the live folder. Removing the links
// first, without following them, leaves only the worktree's own files to delete.

export async function findLinks(root) {
  const found = [];
  const walk = async (dir) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const path = join(dir, entry.name);
      const info = await lstat(path);
      if (info.isSymbolicLink()) found.push(path);
      else if (info.isDirectory()) await walk(path);
    }
  };
  await walk(root);
  return found;
}

async function removeLink(path) {
  try {
    await unlink(path);
  } catch (error) {
    // Older Windows builds remove a junction with rmdir only. rmdir never deletes a non-empty real
    // directory, so the link target is still safe.
    if (!['EPERM', 'EISDIR', 'EACCES'].includes(error.code)) throw error;
    await rmdir(path);
  }
  if (await lstat(path).catch(() => null)) throw new Error(`could not remove link: ${path}`);
}

// Throws (and removes nothing more) when a link cannot be removed; callers must then skip deletion.
export async function unlinkWorktreeLinks(root) {
  for (const path of await findLinks(root)) await removeLink(path);
  const left = await findLinks(root);
  if (left.length) throw new Error(`links still present, refusing to delete worktree: ${left.join(', ')}`);
  return true;
}

export const relativeLinks = async (root) => (await findLinks(root)).map((path) => relative(root, path));
