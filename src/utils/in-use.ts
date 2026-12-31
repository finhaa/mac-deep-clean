import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { isInside } from './paths.js';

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

/** Null when the running processes cannot be read. */
export async function readProcesses(): Promise<Processes | null> {
  const read = await readPsAndLsof(['-d', 'cwd']);
  return read && { folders: read.names, commands: read.commands };
}

/** Null when the running processes cannot be read. */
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
    const names = parseLsofNames(lsof.stdout);
    if (names.length === 0) return null;
    return { names, commands: parseCommands(ps.stdout, [process.pid, process.ppid]) };
  } catch {
    return null;
  }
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
 * True when the project that holds `target` changed in the last days, or a process runs in it or from it.
 * Whatever cannot be read counts as in use. `artifactDirs` are not searched in a project without git.
 */
export async function isInUse(
  target: string,
  processes: Processes | null,
  artifactDirs: readonly string[],
): Promise<boolean> {
  if (!processes) return true;
  try {
    const folder = path.dirname(await fs.realpath(target));
    const checkout = await findCheckout(folder);
    const { trees, changed } = checkout
      ? await readCheckout(checkout)
      : { trees: [folder], changed: await hasNewFile(folder, artifactDirs) };
    return changed || trees.some((tree) => runsIn(tree, processes));
  } catch {
    return true;
  }
}

function runsIn(tree: string, { folders, commands }: Processes): boolean {
  return (
    folders.some((folder) => isInside(tree, folder)) ||
    commands.some((command) => command.includes(`${tree}/`))
  );
}

async function findCheckout(start: string): Promise<string | null> {
  for (let dir = start; ; dir = path.dirname(dir)) {
    const git = await orNull(fs.lstat(path.join(dir, '.git')));
    // A .git file is a linked worktree or a submodule, which purge leaves alone everywhere else too.
    if (git && !git.isDirectory()) throw new Error(`${dir} is not a main checkout`);
    if (git) return dir;
    if (dir === path.dirname(dir)) return null;
  }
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

async function hasNewFile(folder: string, artifactDirs: readonly string[]): Promise<boolean> {
  const names = artifactDirs.flatMap((name, i) =>
    i === 0 ? ['-name', name] : ['-o', '-name', name],
  );
  // -mindepth keeps a project that is itself called `target` or `venv` from being pruned whole.
  const skip = ['-mindepth', '1', '(', ...names, ')', '-prune', '-o'];
  const newFile = ['-type', 'f', '-mtime', `-${USED_WITHIN_DAYS}`, '-print', '-quit'];
  const { stdout } = await execFileAsync('find', [folder, ...skip, ...newFile], {
    timeout: 60_000,
  });
  return stdout !== '';
}

/** Null only when the file is not there; any other error is thrown. */
async function orNull<T>(read: Promise<T>): Promise<T | null> {
  return read.catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
}
