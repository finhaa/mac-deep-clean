import path from 'node:path';
import chalk from 'chalk';
import { stripControl, tildify } from './format.js';
import { HOMES, isInside } from './paths.js';

type WarningKind = 'fda' | 'sudo' | 'appmgmt' | 'cut' | 'other';

interface PermissionWarning {
  kind: WarningKind;
  path: string;
  partialBytes: number;
}

const warnings: PermissionWarning[] = [];

const NOISE_THRESHOLD_BYTES = 100 * 1024 * 1024;

export function addPermissionWarning(target: string, partialBytes = 0): void {
  warnings.push({ kind: inferKind(target), path: target, partialBytes });
}

// macOS App Management refuses changes inside an .app bundle to a process that lacks the permission,
// even to the owner, so the failed path says nothing but the bundle it sits in. A path outside any bundle
// is no case for it. The outermost bundle is the protected one.
export function addAppManagementWarning(failedPath: string): void {
  const parts = path.resolve(failedPath).split(path.sep);
  const at = parts.findIndex((part) => /.\.app$/i.test(part));
  if (at < 0) return;
  warnings.push({ kind: 'appmgmt', path: parts.slice(0, at + 1).join(path.sep), partialBytes: 0 });
}

// A folder search that ran out of time or output space leaves what lies past the cut unseen.
export function addSearchCutWarning(root: string): void {
  warnings.push({ kind: 'cut', path: root, partialBytes: 0 });
}

const SYSTEM_ROOTS = ['/Library', '/private', '/System', '/usr'];

function inferKind(target: string): WarningKind {
  const resolved = path.resolve(target);
  if (HOMES.some((home) => isInside(path.join(home, 'Library'), resolved))) return 'fda';
  if (SYSTEM_ROOTS.some((root) => isInside(root, resolved))) return 'sudo';
  return 'other';
}

function isRunningAsRoot(): boolean {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

export function flushWarnings(): string[] {
  const isRoot = isRunningAsRoot();

  const normalized = warnings.map((w) =>
    isRoot && w.kind === 'sudo' ? { ...w, kind: 'other' as WarningKind } : w,
  );
  warnings.length = 0;

  const fda = normalized.filter((w) => w.kind === 'fda');
  const sudo = normalized.filter((w) => w.kind === 'sudo');
  const other = normalized.filter((w) => w.kind === 'other');
  const appMgmt = normalized.filter((w) => w.kind === 'appmgmt');
  const cut = normalized.filter((w) => w.kind === 'cut');

  const out: string[] = [];

  if (appMgmt.length > 0) {
    out.push(
      `${new Set(appMgmt.map((w) => w.path)).size} .app bundle(s) could not be fully removed; macOS App Management may be blocking it:\n    ${sampleLines(appMgmt)}\n    Fix: System Settings → Privacy & Security → App Management\n    → add ${terminalName()} and restart it.`,
    );
  }

  if (cut.length > 0) {
    out.push(
      `A folder search stopped early, so results under these folders may be missing:\n    ${sampleLines(cut)}`,
    );
  }

  if (fda.length > 0 && sumBytes(fda) >= NOISE_THRESHOLD_BYTES) {
    out.push(
      `${fda.length} path(s) under ~/Library need Full Disk Access (≥ ${formatMb(sumBytes(fda))} partially read):\n    ${sampleLines(fda)}\n    Fix: System Settings → Privacy & Security → Full Disk Access\n    → add ${terminalName()} and restart it.`,
    );
  }

  if (sudo.length > 0 && sumBytes(sudo) >= NOISE_THRESHOLD_BYTES) {
    out.push(
      `${sudo.length} system path(s) are root-owned — FDA can't fix these (≥ ${formatMb(sumBytes(sudo))} partially read):\n    ${sampleLines(sudo)}\n    Fix: npm run build && sudo node dist/index.js scan`,
    );
  }

  if (other.length > 0 && sumBytes(other) >= NOISE_THRESHOLD_BYTES) {
    const note = isRoot ? ' (running as root and still unreadable — likely SIP-protected)' : '';
    out.push(`${other.length} other path(s) were unreadable${note}:\n    ${sampleLines(other)}`);
  }

  return out;
}

// Warnings gather while scanning and again while removing, so a command prints them after each phase.
export function printWarnings(): void {
  const list = flushWarnings();
  if (list.length === 0) return;
  console.log(chalk.yellow('\nWarnings:'));
  for (const w of list) console.log(`  ${chalk.yellow('⚠')} ${w}`);
}

export function hasWarnings(): boolean {
  return warnings.length > 0;
}

function sumBytes(list: PermissionWarning[]): number {
  return list.reduce((sum, w) => sum + w.partialBytes, 0);
}

function displayPath(p: string): string {
  return stripControl(tildify(path.resolve(p)));
}

function sampleLines(list: PermissionWarning[]): string {
  const unique = [...new Set(list.map((w) => displayPath(w.path)))];
  const first = unique.slice(0, 3);
  const rest = unique.length > 3 ? `\n    (+${unique.length - 3} more)` : '';
  return first.join('\n    ') + rest;
}

function formatMb(bytes: number): string {
  return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
}

function terminalName(): string {
  return process.env.TERM_PROGRAM || process.env.TERMINAL_EMULATOR || 'your terminal';
}
