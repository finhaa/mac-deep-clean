import { isCheckedByDefault } from '../scanners/project-artifacts.js';
import type { ScanResult, ScannerReport } from '../types.js';

// A prompt needs a terminal to read keys from; a pipe, a script, CI or an agent has none.
export const interactive = (): boolean => Boolean(process.stdin.isTTY);

export const NO_TERMINAL =
  'No terminal to pick in: pass --yes to take the default selection, or --dry-run to preview it.';

export function pickHint(): string {
  return interactive()
    ? 'Run without --yes to pick them'
    : 'Run in a terminal without --yes to pick them';
}

export function autoSelect(
  reports: ScannerReport[],
  includeAllRisks: boolean,
  explicitCategory = false,
): ScanResult[] {
  return reports
    .flatMap((r) => r.results)
    .filter((item) => includeAllRisks || item.risk === 'safe')
    .filter((item) => explicitCategory || !item.irreversible)
    .filter((item) => !item.byHand)
    .filter((item) => item.category !== 'project-artifacts' || isCheckedByDefault(item.path));
}
