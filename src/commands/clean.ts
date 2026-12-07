import { checkbox, confirm } from '@inquirer/prompts';
import chalk from 'chalk';
import ora from 'ora';
import { runScanners } from '../runner.js';
import { getAllScanners } from '../scanners/index.js';
import type { CleanOptions, CleanResult, ScanResult, ScannerReport } from '../types.js';
import {
  anyAtMost,
  colorRisk,
  colorSize,
  formatBytes,
  markAtMost,
  stripControl,
  truncate,
} from '../utils/format.js';
import { hasContent, partitionCleanable } from '../utils/partition.js';
import { addResult, removalSummary } from '../utils/removal.js';
import { NO_TERMINAL, autoSelect, interactive, pickHint } from '../utils/selection.js';
import { flushWarnings } from '../utils/warnings.js';

export async function cleanCommand(options: CleanOptions = {}): Promise<void> {
  if (!interactive() && !options.yes && !options.dryRun) {
    console.error(chalk.red(NO_TERMINAL));
    process.exitCode = 1;
    return;
  }
  // Without a terminal a dry run previews what --yes would take.
  const unattended = options.yes || !interactive();

  console.log(chalk.bold.cyan('\n🧹 mac-deep-clean\n'));
  if (options.dryRun) console.log(chalk.yellow('DRY RUN — no files will be deleted.\n'));
  if (options.deep) {
    console.log(chalk.yellow(`${deepNotice({ ...options, yes: unattended })}\n`));
  }

  let scanners = getAllScanners();
  if (options.category) {
    scanners = scanners.filter((s) => s.category === options.category);
    if (scanners.length === 0) {
      console.error(chalk.red(`No scanner matches category: ${options.category}`));
      process.exitCode = 1;
      return;
    }
  }
  if (!options.risky && !options.category) {
    scanners = scanners.filter((s) => s.risk !== 'risky');
  }

  const rawReports = await runScanners(scanners, { deep: options.deep });
  const { reports, infoItems } = partitionCleanable(rawReports);
  if (!options.risky && !options.category) {
    for (const report of reports) {
      report.results = report.results.filter((item) => item.risk !== 'risky');
      report.totalSize = report.results.reduce((s, i) => s + i.size, 0);
    }
  }
  const warnings = flushWarnings();
  if (warnings.length > 0) {
    console.log(chalk.yellow('\nWarnings:'));
    for (const w of warnings) console.log(`  ${chalk.yellow('⚠')} ${w}`);
  }
  if (infoItems.length > 0) {
    const infoTotal = infoItems.reduce((s, i) => s + i.size, 0);
    console.log(`\n${chalk.grey(`ℹ Not cleanable by this tool — ${formatBytes(infoTotal)}:`)}`);
    for (const item of infoItems) {
      console.log(
        `  ${chalk.grey('•')} ${truncate(item.label, 50).padEnd(52)} ${colorSize(item.size)}`,
      );
      if (item.description) console.log(`    ${chalk.grey(stripControl(item.description))}`);
    }
  }
  const nonEmpty = reports.filter((r) => hasContent(r.results));
  if (nonEmpty.length === 0) {
    console.log(chalk.green('\n✓ Nothing to clean.\n'));
    return;
  }

  let selected: ScanResult[];

  if (unattended) {
    selected = autoSelect(
      nonEmpty,
      Boolean(options.risky || options.category),
      Boolean(options.category),
    );
    const skipped = nonEmpty.reduce((s, r) => s + r.results.length, 0) - selected.length;
    if (skipped > 0) {
      console.log(chalk.grey(`\n${skippedMessage(skipped, options)}`));
    }
  } else {
    selected = await promptSelection(nonEmpty);
  }

  if (selected.length === 0) {
    console.log(chalk.grey('\nNothing selected. Exiting.\n'));
    return;
  }

  const total = selected.reduce((s, r) => s + r.size, 0);
  const atMost = anyAtMost(selected);
  console.log(
    `\n${chalk.bold('Selected:')} ${selected.length} item(s) — ${markAtMost(total, atMost, colorSize)} to free`,
  );

  if (!options.yes && !options.dryRun) {
    const ok = await confirm({
      message: `Proceed with cleanup? (${markAtMost(total, atMost)})`,
      default: false,
    });
    if (!ok) {
      console.log(chalk.grey('Cancelled.\n'));
      return;
    }
  }

  await executeCleanup(selected, options.dryRun ?? false);
}

async function promptSelection(reports: ScannerReport[]): Promise<ScanResult[]> {
  const picked: ScanResult[] = [];
  for (const report of reports) {
    console.log(
      `\n${chalk.bold(report.name)} ${chalk.grey(`(${report.category})`)} — ${markAtMost(report.totalSize, anyAtMost(report.results), colorSize)} ${chalk.grey(`[${colorRisk(report.risk)}]`)}`,
    );
    console.log(chalk.grey(`  ${report.description}`));

    const choices = report.results.map((r, idx) => ({
      name: `${truncate(r.label, 50).padEnd(52)} ${markAtMost(r.size, r.atMost, colorSize)}`,
      value: idx,
      checked: r.risk === 'safe',
    }));

    const selectedIdx = await checkbox<number>({
      message: `Select items from ${report.name}:`,
      choices,
      pageSize: 15,
      loop: false,
    });
    for (const i of selectedIdx) {
      const item = report.results[i];
      if (item) picked.push(item);
    }
  }
  return picked;
}

async function executeCleanup(selected: ScanResult[], dryRun: boolean): Promise<void> {
  const scanners = getAllScanners();
  const byCategory = new Map<string, ScanResult[]>();
  for (const r of selected) {
    const list = byCategory.get(r.category) ?? [];
    list.push(r);
    byCategory.set(r.category, list);
  }

  const total: CleanResult = { freed: 0, errors: [] };
  let totalAtMost = false;

  for (const [category, items] of byCategory) {
    const scanner = scanners.find((s) => s.category === category);
    if (!scanner) continue;
    const spinner = ora(`Cleaning ${scanner.name}…`).start();
    try {
      const result = await scanner.clean(items, dryRun);
      addResult(total, result);
      const atMost = anyAtMost(items);
      totalAtMost ||= atMost && result.freed > 0;
      spinner[result.incomplete ? 'warn' : 'succeed'](
        `${scanner.name}: ${removalSummary(result, `freed ${markAtMost(result.freed, atMost)}`)}`,
      );
    } catch (err) {
      const message = `${scanner.name}: ${stripControl((err as Error).message)}`;
      spinner.fail(message);
      total.errors.push(message);
    }
  }

  const freed = `Freed ${chalk.bold(markAtMost(total.freed, totalAtMost, colorSize))}`;
  console.log(
    `\n${chalk.bold.green('✓ Done.')} ${removalSummary(total, freed)}${dryRun ? chalk.yellow(' (dry run)') : ''}`,
  );
  const { errors } = total;
  if (errors.length > 0) {
    console.log(chalk.yellow(`\n${errors.length} warning(s):`));
    for (const e of errors.slice(0, 20)) console.log(`  ${chalk.yellow('⚠')} ${stripControl(e)}`);
    if (errors.length > 20) console.log(chalk.grey(`  … and ${errors.length - 20} more`));
  }
  console.log();
}

function deepNotice({ risky, category, yes }: CleanOptions): string {
  if (category && category !== 'electron')
    return 'DEEP mode: --deep only adds Electron app state, and this --category leaves Electron out.';
  if (!risky && !category)
    return 'DEEP mode: Electron app state folders stay hidden; add --risky or --category electron to list them.';
  if (yes && !category)
    return 'DEEP mode: --yes skips Electron app state folders; only --category electron picks them.';
  if (yes)
    return 'DEEP mode: --yes picks every Electron app state folder it finds. Deleting them loses conversations and workspaces.';
  return 'DEEP mode: Electron app state folders will appear, unticked — review carefully before selecting.';
}

function skippedMessage(count: number, options: { risky?: boolean; category?: string }): string {
  const skipped = `Skipped ${count} item(s)`;
  const pick = pickHint();
  if (options.category) return `${skipped} that are only picked by hand. ${pick}.`;
  if (options.risky)
    return `${skipped} that are only picked by hand or need their own --category. ${pick}.`;
  return `${skipped} that are not safe, are only picked by hand or need their own --category. ${pick}, or add --risky for the rest.`;
}
