export type Risk = 'safe' | 'moderate' | 'risky';

export interface ScanResult {
  path: string;
  size: number;
  label: string;
  category: string;
  risk: Risk;
  description?: string;
  /**
   * False when this item is reported for visibility but cannot be cleaned
   * by mac-deep-clean (e.g. Docker Desktop VM disk, which only shrinks
   * via Docker Desktop → Troubleshoot → Clean/Purge data).
   * Defaults to true.
   */
  cleanable?: boolean;
  /**
   * True when the item has no measurable size (a snapshot), so a size of 0
   * must not hide it from the cleanup list.
   */
  virtual?: boolean;
  /**
   * True when deleting the item destroys data that cannot be regenerated,
   * re-downloaded or restored (a backup, a snapshot, a recording, LocalHistory,
   * an archive). `clean --yes` never picks it from a broad `--risky`; the caller
   * must name its `--category`. Every scanner that emits such an item sets it,
   * except four that are `moderate` on purpose: Mail Downloads and Trash (the
   * owner's recorded decision), and the Maven repository and CocoaPods repos, whose
   * only non-downloadable content is a local build that `mvn install` or
   * `pod repo update` recreates.
   */
  irreversible?: boolean;
  /** True when only a person may pick the item: no `--yes` takes it, not even by its `--category`. */
  byHand?: boolean;
  /**
   * True when cleaning the item may give back less than `size`: files shared with
   * other places on disk, or a cleanup that takes only part of what was measured.
   */
  atMost?: boolean;
}

export interface ScannerReport {
  name: string;
  category: string;
  description: string;
  risk: Risk;
  results: ScanResult[];
  totalSize: number;
  error?: string;
}

export interface CleanResult {
  /**
   * Bytes booked for the removals that did not fail. A cleanup run through a command books what it
   * removed: the shrink of the folder it cleans (brew, simctl, Temp Files) or what docker says it
   * reclaimed. A dry run books the scanned size.
   */
  freed: number;
  errors: string[];
  /** True when `freed` was measured on disk after a real cleanup, so it is no upper bound. */
  measured?: boolean;
  /** How many items a removal started on and did not finish; absent when none. */
  incomplete?: number;
}

export interface ScanOptions {
  deep?: boolean;
}

export interface CleanOptions {
  dryRun?: boolean;
  risky?: boolean;
  yes?: boolean;
  category?: string;
  deep?: boolean;
  caches?: boolean;
  json?: boolean;
}
