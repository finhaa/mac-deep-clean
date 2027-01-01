import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const USED_WITHIN_DAYS = 7;

export interface Processes {
  /** The working folder of every process the user may look at. */
  folders: string[];
  /** The command line of every process but this one and its parent. */
  commands: string[];
}

export interface Running {
  /** Every file and folder that a process the user may look at has open, programs included. */
  open: string[];
  commands: string[];
}

/** Null when the running processes cannot be read, or not all of them. */
export async function readProcesses(): Promise<Processes | null> {
  const read = await readPsAndLsof(['-d', 'cwd']);
  return read && { folders: read.names, commands: read.commands };
}

/** Null when the running processes cannot be read, or not all of them. */
export async function readRunning(): Promise<Running | null> {
  const read = await readPsAndLsof([]);
  return read && { open: [...new Set(read.names)], commands: read.commands };
}

async function readPsAndLsof(
  only: string[],
): Promise<{ names: string[]; commands: string[] } | null> {
  const options = {
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'en_US.UTF-8' },
  };
  try {
    // ps goes first: lsof exits 0 and says nothing about the processes a sandbox hides, where ps fails.
    const ps = await execFileAsync('ps', ['-axww', '-o', 'pid=,command='], options);
    const lsof = await execFileAsync('lsof', ['-w', '-n', '-P', ...only, '-Fn'], options);
    if (!isWholeRead(ps.stdout, lsof.stdout, process.pid)) return null;
    return {
      names: parseLsofNames(lsof.stdout),
      commands: parseCommands(ps.stdout, [process.pid, process.ppid]),
    };
  } catch {
    return null;
  }
}

/**
 * Both commands can exit 0 with a part of the answer. A read counts as whole when both lists hold the reader
 * itself and lsof names no record it could not read, which it writes as text where the path belongs.
 */
export function isWholeRead(ps: string, lsof: string, ownPid: number): boolean {
  return (
    new RegExp(`^\\s*${ownPid}\\s`, 'm').test(ps) &&
    new RegExp(`^p${ownPid}$`, 'm').test(lsof) &&
    !/^n[^/].*(?:info error:|not permitted|denied)/im.test(lsof)
  );
}

const LSOF_ESCAPES: Record<string, string> = {
  '\\\\': '\\',
  '\\n': '\n',
  '\\r': '\r',
  '\\t': '\t',
  '\\b': '\b',
  '\\f': '\f',
};

// lsof writes a byte it cannot print as \xHH and a real backslash as two.
export function parseLsofNames(stdout: string): string[] {
  return stdout
    .split('\n')
    .filter((line) => line.startsWith('n/'))
    .map((line) =>
      line
        .slice(1)
        .replace(
          /\\[\\nrtbf]|(?:\\x[0-9a-f]{2})+/g,
          (code) => LSOF_ESCAPES[code] ?? Buffer.from(code.replaceAll('\\x', ''), 'hex').toString(),
        ),
    );
}

export function parseCommands(stdout: string, skipPids: number[]): string[] {
  const commands: string[] = [];
  for (const line of stdout.split('\n')) {
    const [, pid, command] = /^\s*(\d+)\s+(.*)$/.exec(line) ?? [];
    if (command && !skipPids.includes(Number(pid))) commands.push(command);
  }
  return commands;
}

/**
 * False only for a main checkout with its git data in an ordinary `.git` folder, that did not change in the
 * last days and that no process names. Everything else counts as in use, also what cannot be read.
 */
export async function isInUse(target: string, processes: Processes | null): Promise<boolean> {
  if (!processes) return true;
  try {
    const checkout = path.dirname(await fs.realpath(target));
    // A .git file is a linked worktree or a submodule. No .git can mean git data kept elsewhere (GIT_DIR).
    if (!(await fs.lstat(path.join(checkout, '.git'))).isDirectory()) return true;
    const { trees, changed } = await readCheckout(checkout);
    return changed || trees.some((tree) => isNamed(tree, processes));
  } catch {
    return true;
  }
}

// The bare name is enough: a relative argument, another case or a missing slash at the end still names the
// folder. It also holds back a project that only shares its name with something that runs.
function isNamed(tree: string, { folders, commands }: Processes): boolean {
  const name = path
    .basename(tree)
    .normalize('NFC')
    .replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  const named = new RegExp(`(?<![\\p{L}\\p{N}_.-])${name}(?![\\p{L}\\p{N}_-])`, 'iu');
  return [...folders, ...commands].some((line) => named.test(line.normalize('NFC')));
}

// A linked worktree can use the packages of the main checkout, and its commits touch only its own folder
// below .git/worktrees, so every worktree counts as a part of the checkout.
async function readCheckout(checkout: string): Promise<{ trees: string[]; changed: boolean }> {
  const git = path.join(checkout, '.git');
  const linked = await orNull(fs.readdir(path.join(git, 'worktrees'), { withFileTypes: true }));
  const trees = [checkout];
  const gitDirs = [git];
  for (const entry of linked ?? []) {
    if (!entry.isDirectory()) continue;
    const gitDir = path.join(git, 'worktrees', entry.name);
    const pointer = (await fs.readFile(path.join(gitDir, 'gitdir'), 'utf8')).trim();
    const tree = path.dirname(path.resolve(gitDir, pointer));
    trees.push((await orNull(fs.realpath(tree))) ?? tree);
    gitDirs.push(gitDir);
  }

  const since = Date.now() - USED_WITHIN_DAYS * 24 * 60 * 60 * 1000;
  for (const gitDir of gitDirs) {
    const head = await fs.stat(path.join(gitDir, 'HEAD'));
    const index = await orNull(fs.stat(path.join(gitDir, 'index')));
    const log = await orNull(fs.stat(path.join(gitDir, 'logs/HEAD')));
    if ([head, index, log].some((file) => file && file.mtimeMs > since)) {
      return { trees, changed: true };
    }
  }
  return { trees, changed: false };
}

/** Null only when the file is not there; any other error is thrown. */
async function orNull<T>(read: Promise<T>): Promise<T | null> {
  return read.catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
}
