import path from 'node:path';
import type { CleanResult, ScanResult } from '../types.js';
import { canWriteDir, clearDir, getSize, pathExists } from '../utils/fs.js';
import { HOME } from '../utils/paths.js';
import { addResult } from '../utils/removal.js';
import { BaseScanner } from './base-scanner.js';

export class DiagnosticReportsScanner extends BaseScanner {
  readonly name = 'Diagnostic Reports';
  readonly category = 'diagnostic-reports';
  readonly description = 'Crash reports and diagnostic logs';
  readonly risk = 'moderate' as const;

  targets: Array<{ path: string; label: string }> = [
    {
      path: path.join(HOME, 'Library/Logs/DiagnosticReports'),
      label: 'User DiagnosticReports',
    },
    { path: '/Library/Logs/DiagnosticReports', label: 'System DiagnosticReports' },
  ];

  async scan(): Promise<ScanResult[]> {
    const results: ScanResult[] = [];
    for (const t of this.targets) {
      if (!(await pathExists(t.path)) || !(await canWriteDir(t.path))) continue;
      const size = await getSize(t.path);
      if (size === 0) continue;
      results.push({
        path: t.path,
        size,
        label: t.label,
        category: this.category,
        risk: this.risk,
        byHand: true,
        description:
          'Crash reports, hang reports, spindumps; nothing makes them again, so --yes never removes them',
      });
    }
    return results;
  }

  override async clean(results: ScanResult[], dryRun = false): Promise<CleanResult> {
    const result: CleanResult = { freed: 0, errors: [] };
    for (const r of results) {
      if (dryRun) result.freed += r.size;
      else addResult(result, await clearDir(r.path));
    }
    return result;
  }
}
