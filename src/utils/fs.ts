import fs from 'node:fs/promises';
import path from 'node:path';
import type { CleanResult } from '../types.js';
import { run, shellQuote } from './exec.js';
import { assertSafeToDelete } from './paths.js';
import { IncompleteRemovalError, addFailure } from './removal.js';
import { addAppManagementWarning, addPermissionWarning } from './warnings.js';

const SIZE_TIMEOUT_MS = 30_000;

function isPermissionError(stderr: string): boolean {
  return /Operation not permitted|Permission denied/i.test(stderr);
}

export async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

// Removing an entry takes write and search permission on the folder that holds it.
export async function canWriteDir(dir: string): Promise<boolean> {
  try {
    await fs.access(dir, fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Opening a file to read and truncate it takes read and write permission on the file itself.
export async function canWriteFile(file: string): Promise<boolean> {
  try {
    await fs.access(file, fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

// Whether this process could remove the whole tree: every folder in it must be writable and searchable,
// and a sticky folder inside also needs every entry to be this user's. Symlinks are not followed.
export async function canRemoveTree(root: string): Promise<boolean> {
  const uid = process.getuid?.();
  const pending = [root];
  try {
    while (pending.length > 0) {
      const dir = pending.pop() as string;
      if (!(await canWriteDir(dir))) return false;
      const sticky = ((await fs.lstat(dir)).mode & 0o1000) !== 0;
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const child = path.join(dir, entry.name);
        if (sticky && (await fs.lstat(child)).uid !== uid) return false;
        if (entry.isDirectory()) pending.push(child);
      }
    }
    return true;
  } catch {
    return false;
  }
}

export async function ownerUid(p: string): Promise<number | undefined> {
  try {
    return (await fs.lstat(p)).uid;
  } catch {
    return undefined;
  }
}

export async function isDirectory(p: string): Promise<boolean> {
  try {
    const st = await fs.lstat(p);
    return st.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Compute size in bytes. Uses `du -sk` with a 30s timeout to avoid hangs
 * on SIP-protected or very large directories. Returns 0 on failure.
 */
export async function getSize(p: string): Promise<number> {
  if (!(await pathExists(p))) return 0;
  try {
    const st = await fs.lstat(p);
    if (st.isSymbolicLink()) return 0;
    if (st.isFile()) return st.size;
  } catch {
    return 0;
  }
  const { stdout, stderr, code } = await run(`du -sk ${shellQuote(p)}`, {
    timeout: SIZE_TIMEOUT_MS,
  });
  if (code !== 0 && !stdout.trim()) {
    if (stderr && isPermissionError(stderr)) addPermissionWarning(p, 0);
    return 0;
  }
  const match = stdout.trim().split(/\s+/)[0];
  const kb = match ? Number.parseInt(match, 10) : 0;
  const bytes = Number.isFinite(kb) ? kb * 1024 : 0;
  if (stderr && isPermissionError(stderr)) addPermissionWarning(p, bytes);
  return bytes;
}

export async function listDir(p: string): Promise<string[]> {
  try {
    return await fs.readdir(p);
  } catch {
    return [];
  }
}

/**
 * Checks `target` and returns the path to delete, as the kernel spells it. The parent is resolved first,
 * so a symlinked parent component cannot lead a lexically safe path into a protected one. A leaf that is
 * not a symlink is resolved too, so the guard compares the folder the volume really names, not a case or
 * Unicode spelling of it; a symlink leaf is left alone because removing a symlink removes only the link.
 */
export async function resolveDeletionTarget(target: string): Promise<string> {
  assertSafeToDelete(target);
  const resolved = path.resolve(target);
  const parent = await fs.realpath(path.dirname(resolved)).catch(() => null);
  if (!parent) return resolved;
  const real = await resolveLeaf(path.join(parent, path.basename(resolved)));
  assertSafeToDelete(real);
  return real;
}

/**
 * The real path of a leaf that is not a symlink, or the leaf itself when it is one or is gone. A leaf
 * swapped between the lstat and the realpath would send the delete to wherever the swap points, so the
 * real path must name the inode the lstat saw.
 */
async function resolveLeaf(leaf: string): Promise<string> {
  const seen = await fs.lstat(leaf, { bigint: true }).catch(() => null);
  if (!seen || seen.isSymbolicLink()) return leaf;
  const real = await fs.realpath(leaf).catch(() => leaf);
  const now = await fs.lstat(real, { bigint: true }).catch(() => null);
  if (now && (now.dev !== seen.dev || now.ino !== seen.ino)) {
    throw new Error(`Refusing to delete ${leaf}: it changed while it was being checked`);
  }
  return real;
}

// A folder that fails to go may already have lost files; anything else that fails to go is still whole.
// `force` ignores a missing path, and only that, so no existence check may stand in front of this.
async function removeResolved(real: string): Promise<void> {
  try {
    await fs.rm(real, { recursive: true, force: true });
  } catch (err) {
    if (!(await isDirectory(real))) {
      hintAppManagement(err, real);
      throw err;
    }
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EACCES' && code !== 'EPERM')
      throw new IncompleteRemovalError((err as Error).message);
    try {
      await grantOwnerAccess(real);
      await fs.rm(real, { recursive: true, force: true });
    } catch (retry) {
      hintAppManagement(retry, real);
      throw new IncompleteRemovalError((retry as Error).message);
    }
  }
}

// A refused remove inside an .app bundle is App Management's doing when the owner could not even change the
// mode; the error names the entry that failed, the target is the fallback when it does not.
function hintAppManagement(err: unknown, target: string): void {
  const { code, path: failed } = err as NodeJS.ErrnoException;
  if (code === 'EACCES' || code === 'EPERM') addAppManagementWarning(failed ?? target);
}

// A folder of ours without the owner write bit (a cached .app bundle, say) keeps its children: give the
// bits back to the folders we own inside the target, never following a symlink, then the remove can finish.
// Best effort: a folder that vanished, cannot be read or whose mode cannot change is skipped (a refused
// folder is not entered), so the second remove is the only source of the error. The lstat and the chmod are
// separate calls; swapping the folder for a symlink between them needs write access to its parent, and a
// second lstat would sit in the same window.
async function grantOwnerAccess(dir: string): Promise<void> {
  const stat = await fs.lstat(dir).catch(() => null);
  if (!stat?.isDirectory() || stat.uid !== process.getuid?.()) return;
  if ((stat.mode & 0o700) !== 0o700) {
    const granted = await fs.chmod(dir, (stat.mode & 0o7777) | 0o700).then(
      () => true,
      () => false,
    );
    if (!granted) return;
  }
  for (const name of await listDir(dir)) await grantOwnerAccess(path.join(dir, name));
}

export async function safeRemove(target: string): Promise<void> {
  await removeResolved(await resolveDeletionTarget(target));
}

/**
 * Remove the contents of a directory but keep the directory itself and any child named in `keep`.
 * `freed` counts only children that are really gone; every other child adds a message to `errors`.
 */
export async function clearDir(dir: string, keep: readonly string[] = []): Promise<CleanResult> {
  const result: CleanResult = { freed: 0, errors: [] };
  if (!(await isDirectory(dir))) return result;
  for (const name of await listDir(dir)) {
    if (keep.includes(name)) continue;
    const child = path.join(dir, name);
    const size = await getSize(child);
    try {
      await removeResolved(await resolveDeletionTarget(child));
      if (await pathExists(child)) throw new IncompleteRemovalError('still exists after removal');
      result.freed += size;
    } catch (err) {
      addFailure(result, child, err);
    }
  }
  return result;
}

/** Bytes under `dir`, leaving out the children named in `keep`. */
export async function sizeExcluding(dir: string, keep: readonly string[]): Promise<number> {
  let total = 0;
  for (const name of await listDir(dir)) {
    if (!keep.includes(name)) total += await getSize(path.join(dir, name));
  }
  return total;
}
