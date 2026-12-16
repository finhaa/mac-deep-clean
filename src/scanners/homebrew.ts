import type { CleanResult, ScanResult } from '../types.js';
import { asInvokingUser, run } from '../utils/exec.js';
import { getSize, pathExists } from '../utils/fs.js';
import { IncompleteRemovalError, addFailure } from '../utils/removal.js';
import { BaseScanner } from './base-scanner.js';

export class HomebrewScanner extends BaseScanner {
  readonly name = 'Homebrew';
  readonly category = 'homebrew';
  readonly description = 'Homebrew downloads cache and old formula versions';
  readonly risk = 'safe' as const;

  async scan(): Promise<ScanResult[]> {
    const probe = await run(asInvokingUser('command -v brew'), { timeout: 3000 });
    if (probe.code !== 0) return [];
    const { stdout, code } = await run(asInvokingUser('brew --cache'), { timeout: 5000 });
    if (code !== 0) return [];
    const cachePath = stdout.trim();
    if (!cachePath) return [];
    if (!(await pathExists(cachePath))) return [];
    const size = await getSize(cachePath);
    if (size === 0) return [];
    return [
      {
        path: 'brew:cleanup',
        size,
        label: 'Homebrew cache & old versions',
        category: this.category,
        risk: this.risk,
        description: `brew cleanup -s --prune=all, frees at most this size (cache at ${cachePath})`,
        atMost: true,
      },
    ];
  }

  override async clean(results: ScanResult[], dryRun = false): Promise<CleanResult> {
    const result: CleanResult = { freed: 0, errors: [] };
    for (const r of results) {
      if (dryRun) {
        result.freed += r.size;
        continue;
      }
      const cache = await run(asInvokingUser('brew --cache'), { timeout: 5000 });
      const cachePath = cache.stdout.trim();
      if (cache.code !== 0 || !cachePath) {
        addFailure(result, 'brew --cache', new Error(cache.stderr.trim() || 'no cache path'));
        continue;
      }
      const before = await getSize(cachePath);
      const { code, stderr } = await run(asInvokingUser('brew cleanup -s --prune=all'), {
        timeout: 120_000,
      });
      if (code !== 0) {
        addFailure(result, 'brew cleanup', new IncompleteRemovalError(stderr));
        continue;
      }
      result.freed += Math.max(0, before - (await getSize(cachePath)));
      result.measured = true;
    }
    return result;
  }
}
