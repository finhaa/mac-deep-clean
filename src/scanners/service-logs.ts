import fs from 'node:fs/promises';
import path from 'node:path';
import type { CleanResult, ScanResult } from '../types.js';
import { listDir, resolveDeletionTarget } from '../utils/fs.js';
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
        if (!stat?.isFile() || stat.size < MIN_SIZE) continue;
        if (!(await canWrite(file))) continue;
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
        const target = await resolveDeletionTarget(r.path);
        const stat = await fs.lstat(target);
        if (!stat.isFile()) throw new Error('no longer a regular file');
        if (!dryRun) await fs.truncate(target, 0);
        result.freed += stat.size;
      } catch (err) {
        addFailure(result, r.path, err);
      }
    }
    return result;
  }
}

async function canWrite(file: string): Promise<boolean> {
  try {
    await fs.access(file, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}
