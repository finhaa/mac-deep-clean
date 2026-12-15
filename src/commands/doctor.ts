import path from 'node:path';
import chalk from 'chalk';
import ora from 'ora';
import { runScanners } from '../runner.js';
import { getAllScanners } from '../scanners/index.js';
import { run } from '../utils/exec.js';
import {
  anyAtMost,
  colorRisk,
  colorSize,
  formatBytes,
  markAtMost,
  stripControl,
} from '../utils/format.js';
import { getSize, pathExists } from '../utils/fs.js';
import { partitionCleanable } from '../utils/partition.js';
import { HOME } from '../utils/paths.js';
import { printWarnings } from '../utils/warnings.js';

interface DiskInfo {
  total: number;
  used: number;
  free: number;
  percentUsed: number;
}

async function getDiskInfo(): Promise<DiskInfo | null> {
  // On macOS `/` is the sealed system volume (about 13 GB used); the user's data lives on the Data volume.
  const volume = process.platform === 'darwin' ? '/System/Volumes/Data' : '/';
  const { stdout, code } = await run(`df -k ${volume}`, { timeout: 5000 });
  if (code !== 0) return null;
  const lines = stdout.trim().split('\n');
  if (lines.length < 2) return null;
  const parts = lines[1]!.split(/\s+/);
  const used = Number.parseInt(parts[2] ?? '0', 10) * 1024;
  const free = Number.parseInt(parts[3] ?? '0', 10) * 1024;
  // On a shared APFS container the 1024-blocks column is the whole container, so the volume's own
  // total is used plus free, the same base `df` uses for its Capacity column.
  const total = used + free;
  return {
    total,
    used,
    free,
    percentUsed: total > 0 ? (used / total) * 100 : 0,
  };
}

async function topHomeConsumers(): Promise<Array<{ path: string; size: number }>> {
  const candidates = [
    'Library/Application Support',
    'Library/Containers',
    'Library/Group Containers',
    'Library/Caches',
    'Library/Developer',
    'Library/Logs',
    'Documents',
    'Downloads',
    'Movies',
    'Pictures',
  ];
  const results: Array<{ path: string; size: number }> = [];
  for (const rel of candidates) {
    const target = path.join(HOME, rel);
    if (!(await pathExists(target))) continue;
    const size = await getSize(target);
    results.push({ path: `~/${rel}`, size });
  }
  return results.sort((a, b) => b.size - a.size);
}

export async function doctorCommand(): Promise<void> {
  console.log(chalk.bold.cyan('\n🩺 System Diagnostic\n'));

  const diskSpinner = ora('Checking disk…').start();
  const disk = await getDiskInfo();
  diskSpinner.stop();

  if (disk) {
    const freePct = 100 - disk.percentUsed;
    console.log(
      `${chalk.bold('Disk:')} ${formatBytes(disk.total)} total | ${formatBytes(disk.used)} used | ${formatBytes(disk.free)} free (${freePct.toFixed(1)}%)`,
    );
    if (freePct < 10) console.log(chalk.red.bold('⚠️  Low disk space!'));
    else if (freePct < 20) console.log(chalk.yellow('⚠ Disk filling up'));
  }

  const topSpinner = ora('Computing top space consumers…').start();
  const top = await topHomeConsumers();
  topSpinner.succeed('Top consumers:');
  for (const [i, entry] of top.slice(0, 8).entries()) {
    console.log(`  ${chalk.grey(`${i + 1}.`)} ${entry.path.padEnd(38)} ${colorSize(entry.size)}`);
  }

  console.log(chalk.bold.cyan('\nRunning scanners…\n'));
  const { reports, infoItems } = partitionCleanable(await runScanners(getAllScanners()));
  const sorted = [...reports].sort((a, b) => b.totalSize - a.totalSize);

  console.log(chalk.bold('\nRecommendations:'));
  let hasRec = false;
  for (const r of sorted) {
    if (r.totalSize < 1024 ** 3) continue;
    hasRec = true;
    const marker = r.risk === 'risky' ? chalk.red('⚠') : chalk.yellow('⚠');
    console.log(
      `  ${marker} ${r.name}: ${markAtMost(r.totalSize, anyAtMost(r.results), colorSize)} ${chalk.grey(`[${colorRisk(r.risk)}]`)} — ${chalk.cyan(`mac-deep-clean clean --category ${r.category}`)}`,
    );
  }
  if (!hasRec) console.log(chalk.green('  ✓ Nothing significant to recommend.'));

  if (infoItems.length > 0) {
    console.log(`\n${chalk.grey('ℹ Not cleanable by this tool:')}`);
    for (const item of infoItems) {
      console.log(`  ${chalk.grey('•')} ${stripControl(item.label)} ${colorSize(item.size)}`);
      if (item.description) console.log(`    ${chalk.grey(stripControl(item.description))}`);
    }
  }

  const total = reports.reduce((s, r) => s + r.totalSize, 0);
  const atMost = anyAtMost(reports.flatMap((r) => r.results));
  console.log(`\n${chalk.bold('Total potential:')} ${markAtMost(total, atMost, colorSize)}\n`);
  printWarnings();
}
