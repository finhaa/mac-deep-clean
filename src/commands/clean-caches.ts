import fs from 'node:fs/promises';
import path from 'node:path';
import chalk from 'chalk';
import type { CleanOptions } from '../types.js';
import { CACHES, type CacheEntry } from '../utils/cache-list.js';
import { formatBytes, stripControl } from '../utils/format.js';
import { getSize, isDirectory, pathExists, safeRemove } from '../utils/fs.js';
import { type Running, readRunning } from '../utils/in-use.js';
import { HOME, isInside } from '../utils/paths.js';
import { printWarnings } from '../utils/warnings.js';

const MIN_BYTES = 1024 * 1024;
const THROUGH_LINK = 'reached through a symlink, or not a folder';

export interface CachesReport {
  dryRun: boolean;
  /** Bytes of the removed folders as measured before the delete. */
  freed: number;
  removed: Array<{ path: string; size: number }>;
  skipped: Array<{ path: string; size?: number; reason: string }>;
  failed: Array<{ path: string; error: string }>;
}

export async function cleanCachesCommand(
  options: CleanOptions,
  run: typeof cleanCaches = cleanCaches,
): Promise<void> {
  const problem = badOptions(options);
  if (problem) {
    console.error(chalk.red(problem));
    process.exitCode = 1;
    return;
  }
  const report = await run(HOME, options.dryRun ?? false);
  if (report.failed.length > 0) process.exitCode = 1;
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  for (const { path: target, size } of report.removed)
    console.log(`${chalk.green('✓')} ${stripControl(target)} — ${formatBytes(size)}`);
  for (const { path: target, reason } of report.skipped)
    console.log(chalk.grey(`- ${stripControl(target)} — skipped: ${reason}`));
  for (const { path: target, error } of report.failed)
    console.log(`${chalk.yellow('⚠')} ${stripControl(target)} — ${stripControl(error)}`);
  const freed = `Freed ${formatBytes(report.freed)}`;
  console.log(`\n${freed}${report.dryRun ? chalk.yellow(' (dry run)') : ''}`);
  printWarnings();
}

function badOptions(options: CleanOptions): string | null {
  if (!options.caches) return '--json only works with --caches.';
  if (options.risky || options.deep || options.category)
    return '--caches takes a fixed list: it cannot be combined with --risky, --deep or --category.';
  if (!options.yes && !options.dryRun) return '--caches needs --yes, or --dry-run to preview it.';
  return null;
}

export async function cleanCaches(
  home: string,
  dryRun: boolean,
  read: () => Promise<Running | null> = readRunning,
): Promise<CachesReport> {
  const report: CachesReport = { dryRun, freed: 0, removed: [], skipped: [], failed: [] };
  const realHome = await fs.realpath(home);
  for (const cache of CACHES) {
    const target = path.join(realHome, cache.path);
    if (!(await pathExists(target))) continue;
    if (!(await isPlainFolder(realHome, cache.path))) {
      report.skipped.push({ path: target, reason: THROUGH_LINK });
      continue;
    }
    const size = await getSize(target);
    if (size < MIN_BYTES) continue;
    // Read again for every folder: an app opened during the run keeps its cache.
    const reason = whyInUse(cache, [realHome, home], await read());
    if (reason) {
      report.skipped.push({ path: target, size, reason });
      continue;
    }
    try {
      if (!dryRun) {
        if (!(await isPlainFolder(realHome, cache.path))) throw new Error(THROUGH_LINK);
        await safeRemove(target);
      }
      report.removed.push({ path: target, size });
      report.freed += size;
    } catch (err) {
      report.failed.push({ path: target, error: (err as Error).message });
    }
  }
  return report;
}

/** True when every part of `rel` below `home` is a real folder, so a delete stays below `home`. */
async function isPlainFolder(home: string, rel: string): Promise<boolean> {
  let dir = home;
  for (const part of rel.split('/')) {
    dir = path.join(dir, part);
    if (!(await isDirectory(dir))) return false;
  }
  return true;
}

/** `homes` are the spellings of the home folder, the real one first. */
export function whyInUse(
  { path: rel, data, app, tools }: CacheEntry,
  homes: [string, ...string[]],
  running: Running | null,
): string | null {
  if (!running) return 'the running processes could not be read';
  const { open, commands } = running;
  const folders = [rel, ...(data ? [data] : [])].map((sub) => path.join(homes[0], sub));
  if (open.some((file) => folders.some((folder) => isInside(folder, file))))
    return 'a process has a file open in it or in the data of its app';
  if (commands.some((command) => homes.some((home) => command.includes(`${home}/${rel}/`))))
    return 'a process was started from it';
  if (app && [...open, ...commands].some((line) => line.includes(`/${app}.app/`)))
    return `${app} is running`;
  // The name alone, as a program or as a script: npm, npm-cli.js, pip3.12.
  const tool = tools && new RegExp(`(^|[\\s/])(${tools})([-.\\d][\\w.-]*)?(\\s|$)`);
  if (tool && commands.some((command) => tool.test(command)))
    return 'its package manager is running';
  return null;
}
