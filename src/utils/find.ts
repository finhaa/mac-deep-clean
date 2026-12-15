import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { isStrictlyInside } from './paths.js';
import { addSearchCutWarning } from './warnings.js';

const execFileAsync = promisify(execFile);

export type FindRunner = (args: string[]) => Promise<string>;

// A full walk of a ~/code with hundreds of clones took about 80 s, so the limit only stops a find that hangs.
const FIND_TIMEOUT_MS = 10 * 60_000;

// No shell, so a path cannot be reinterpreted. find exits 1 when it meets an unreadable directory
// but still prints the rest; on a timeout, a full buffer or any signal the output is cut, which
// parseRecords handles by dropping the unterminated tail, and the user is told that the search stopped early.
export async function runFind(
  args: string[],
  timeout = FIND_TIMEOUT_MS,
  maxBuffer = 64 * 1024 * 1024,
): Promise<string> {
  try {
    const { stdout } = await execFileAsync('find', args, { timeout, maxBuffer });
    return stdout;
  } catch (err) {
    const { stdout, killed, signal, code } = err as {
      stdout?: string;
      killed?: boolean;
      signal?: string | null;
      code?: unknown;
    };
    if (killed || signal || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      addSearchCutWarning(args[0] ?? '');
    }
    return stdout ?? '';
  }
}

// -print0 ends every record with NUL, the one byte a file name cannot hold. Whatever follows the
// last NUL was cut off mid-path and must never be treated as a path.
function parseRecords(stdout: string): string[] {
  const records = stdout.split('\0');
  records.pop();
  return records;
}

/**
 * Directories named one of `names` anywhere under `root`, never descending into a match or into a
 * `.git` folder (which holds no project files; it is returned only when asked for by name).
 * Every returned path is strictly inside `root` and ends in one of `names`.
 */
export async function findDirsNamed(
  root: string,
  names: readonly string[],
  runner: FindRunner = runFind,
): Promise<string[]> {
  const nameExpr = names.flatMap((name, i) => (i === 0 ? ['-name', name] : ['-o', '-name', name]));
  const stdout = await runner([
    root,
    '-type',
    'd',
    '(',
    ...nameExpr,
    ')',
    '-prune',
    '-print0',
    '-o',
    '-type',
    'd',
    '-name',
    '.git',
    '-prune',
  ]);
  const found = parseRecords(stdout).filter(
    (record) => names.includes(path.basename(record)) && isStrictlyInside(root, record),
  );
  return [...new Set(found)];
}
