import path from 'node:path';
import { checkbox, confirm } from '@inquirer/prompts';
import chalk from 'chalk';
import ora from 'ora';
import {
  ProjectArtifactsScanner,
  checkPurgeRoot,
  isCheckedByDefault,
} from '../scanners/project-artifacts.js';
import type { CleanResult, ScanResult } from '../types.js';
import { anyAtMost, colorSize, markAtMost, stripControl, truncate } from '../utils/format.js';
import { isDirectory, resolveDeletionTarget, safeRemove } from '../utils/fs.js';
import { USED_WITHIN_DAYS } from '../utils/in-use.js';
import { expandHome } from '../utils/paths.js';
import { addFailure, removalSummary } from '../utils/removal.js';
import { NO_TERMINAL, interactive, pickHint } from '../utils/selection.js';
import { printWarnings } from '../utils/warnings.js';

interface PurgeOptions {
  dryRun?: boolean;
  yes?: boolean;
  path?: string[];
  exclude?: string[];
}

export async function purgeCommand(options: PurgeOptions = {}): Promise<void> {
  if (!interactive() && !options.yes && !options.dryRun) {
    console.error(chalk.red(NO_TERMINAL));
    process.exitCode = 1;
    return;
  }

  console.log(chalk.bold.cyan('\n🗑  mac-deep-clean purge — project build artifacts\n'));
  if (options.dryRun) console.log(chalk.yellow('DRY RUN — no files will be deleted.\n'));

  const scanner = new ProjectArtifactsScanner();
  if (options.path && options.path.length > 0) {
    const resolved: string[] = [];
    for (const p of options.path) {
      const expanded = path.resolve(expandHome(p));
      if (!(await isDirectory(expanded))) {
        console.error(chalk.red(`Not a directory: ${stripControl(expanded)}`));
        process.exitCode = 1;
        return;
      }
      const { real, problem } = await checkPurgeRoot(expanded);
      if (problem) {
        console.error(chalk.red(`Refusing to purge from a search root: ${stripControl(problem)}`));
        process.exitCode = 1;
        return;
      }
      resolved.push(real);
    }
    scanner.searchRoots = resolved;
  }

  if (options.exclude && options.exclude.length > 0) {
    scanner.excludeRoots = options.exclude.map((p) => path.resolve(expandHome(p)));
  }

  const spinner = ora('Walking project roots…').start();
  const results = await scanner.scan();
  spinner.succeed(`Found ${results.length} build artifact dir(s)`);
  printWarnings();

  if (results.length === 0) {
    console.log(chalk.green('\n✓ Nothing to purge.\n'));
    return;
  }

  const total = results.reduce((s, r) => s + r.size, 0);
  const atMost = anyAtMost(results);
  console.log(`\n${chalk.bold('Total reclaimable:')} ${markAtMost(total, atMost, colorSize)}\n`);
  const row = (r: ScanResult) =>
    `${truncate(r.label, 60).padEnd(62)} ${markAtMost(r.size, r.atMost, colorSize)}`;

  const inUse = results.filter((r) => r.byHand && isCheckedByDefault(r.path)).length;
  const inUseNote = `${inUse} dir(s) of a project in use (changed in the last ${USED_WITHIN_DAYS} days, named by a process, without a .git folder of its own, or not readable)`;

  let selected: ScanResult[];

  // Without a terminal a dry run previews what --yes would take.
  if (options.yes || !interactive()) {
    selected = results.filter(pickedByDefault);
    for (const r of selected.slice(0, 30)) {
      console.log(`  ${chalk.grey('•')} ${row(r)}`);
    }
    if (selected.length > 30) {
      console.log(chalk.grey(`  … and ${selected.length - 30} more`));
    }
    const skipped = results.length - selected.length - inUse;
    if (skipped > 0) {
      console.log(chalk.grey(`\nSkipped ${skipped} virtualenv dir(s). ${pickHint()}.`));
    }
    if (inUse > 0) console.log(chalk.grey(`\nSkipped ${inUseNote}. ${pickHint()}.`));
  } else {
    if (inUse > 0) console.log(chalk.grey(`Not ticked: ${inUseNote}.\n`));
    const choices = results.map((r, idx) => ({
      name: row(r),
      value: idx,
      checked: pickedByDefault(r),
    }));

    const selectedIdx = await checkbox<number>({
      message: `Select dirs to delete (${markAtMost(total, atMost)} total):`,
      choices,
      pageSize: 20,
      loop: false,
    });

    selected = selectedIdx.map((i) => results[i]).filter(Boolean) as ScanResult[];
  }

  if (selected.length === 0) {
    console.log(chalk.grey('\nNothing selected. Exiting.\n'));
    return;
  }

  const selectedTotal = selected.reduce((s, r) => s + r.size, 0);
  const selectedAtMost = anyAtMost(selected);
  console.log(
    `\n${chalk.bold('Selected:')} ${selected.length} dir(s) — ${markAtMost(selectedTotal, selectedAtMost, colorSize)} to free`,
  );

  if (!options.yes && !options.dryRun) {
    const ok = await confirm({
      message: `Proceed with deletion? (${markAtMost(selectedTotal, selectedAtMost)})`,
      default: false,
    });
    if (!ok) {
      console.log(chalk.grey('Cancelled.\n'));
      return;
    }
  }

  await deleteAll(selected, options.dryRun ?? false);
}

const pickedByDefault = (r: ScanResult): boolean => !r.byHand && isCheckedByDefault(r.path);

async function deleteAll(results: ScanResult[], dryRun: boolean): Promise<void> {
  const result: CleanResult = { freed: 0, errors: [] };
  const spinner = ora(`Deleting ${results.length} dirs…`).start();
  for (const r of results) {
    try {
      if (dryRun) await resolveDeletionTarget(r.path);
      else await safeRemove(r.path);
      result.freed += r.size;
    } catch (err) {
      addFailure(result, r.path, err);
    }
  }
  const freed = `Freed ${markAtMost(result.freed, anyAtMost(results))}`;
  spinner[result.incomplete ? 'warn' : 'succeed'](
    `${removalSummary(result, freed)}${dryRun ? ' (dry run)' : ''}`,
  );
  const { errors } = result;
  if (errors.length > 0) {
    console.log(chalk.yellow(`\n${errors.length} warning(s):`));
    for (const e of errors.slice(0, 20)) console.log(`  ${chalk.yellow('⚠')} ${stripControl(e)}`);
  }
  printWarnings();
  console.log();
}
