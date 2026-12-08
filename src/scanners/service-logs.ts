import fs from 'node:fs/promises';
import path from 'node:path';
import type { CleanResult, ScanResult } from '../types.js';
import { canWriteFile, listDir, resolveDeletionTarget } from '../utils/fs.js';
import { addFailure } from '../utils/removal.js';
import { BaseScanner } from './base-scanner.js';

const MIN_SIZE = 10 * 1024 * 1024;

export class ServiceLogsScanner extends BaseScanner {
  readonly name = 'Homebrew Service Logs';
  readonly category = 'service-logs';
  readonly description =
    'Logs that brew services (postgres, redis, mysql…) append to under var/log, emptied in place';
  readonly risk = 'safe' as const;

  // ponytail: Apple Silicon prefix only; Intel's /usr/local sits under the protected /usr subtree.
  roots = ['/opt/homebrew/var/log'];

  async scan(): Promise<ScanResult[]> {
    const results: ScanResult[] = [];
    for (const root of this.roots) {
      for (const name of await listDir(root)) {
        const file = path.join(root, name);
        const stat = await fs.lstat(file).catch(() => null);
        if (!stat?.isFile() || stat.nlink > 1 || stat.size < MIN_SIZE) continue;
        if (!(await canWriteFile(file))) continue;
        results.push({
          path: file,
          size: stat.size,
          label: name,
          category: this.category,
          risk: this.risk,
          description:
            'Emptied, not deleted: the running service keeps the file open, so a delete would free nothing',
        });
      }
    }
    return results;
  }

  // A file a running service holds open frees its space only when truncated; an unlink leaves the blocks in use.
  override async clean(results: ScanResult[], dryRun = false): Promise<CleanResult> {
    const result: CleanResult = { freed: 0, errors: [] };
    for (const r of results) {
      try {
        result.freed += await emptyInPlace(await resolveDeletionTarget(r.path), dryRun);
      } catch (err) {
        addFailure(result, r.path, err);
      }
    }
    return result;
  }
}

// Opened without following a symlink and judged on the open handle, so a swap after the scan cannot
// aim the truncate at another file; a second hard link would let it reach a file outside the log folder,
// and a pipe swapped in must fail to open instead of blocking the clean.
async function emptyInPlace(file: string, dryRun: boolean): Promise<number> {
  const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY } = fs.constants;
  const handle = await fs.open(file, (dryRun ? O_RDONLY : O_WRONLY) | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('no longer a plain log file');
    if (!dryRun) await handle.truncate(0);
    return stat.size;
  } finally {
    await handle.close();
  }
}
