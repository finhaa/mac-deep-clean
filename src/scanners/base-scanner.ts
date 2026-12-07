import type { CleanResult, Risk, ScanOptions, ScanResult } from '../types.js';
import { safeRemove } from '../utils/fs.js';
import { addFailure } from '../utils/removal.js';

export abstract class BaseScanner {
  abstract readonly name: string;
  abstract readonly category: string;
  abstract readonly description: string;
  abstract readonly risk: Risk;

  abstract scan(options?: ScanOptions): Promise<ScanResult[]>;

  async clean(results: ScanResult[], dryRun = false): Promise<CleanResult> {
    const result: CleanResult = { freed: 0, errors: [] };
    for (const r of results) {
      try {
        if (!dryRun) await safeRemove(r.path);
        result.freed += r.size;
      } catch (err) {
        addFailure(result, r.path, err);
      }
    }
    return result;
  }
}
