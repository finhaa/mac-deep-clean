#!/usr/bin/env node
import { createRequire } from 'node:module';
import { Command } from 'commander';
import { cleanCachesCommand } from './commands/clean-caches.js';
import { cleanCommand } from './commands/clean.js';
import { doctorCommand } from './commands/doctor.js';
import { duplicatesCommand } from './commands/duplicates.js';
import { purgeCommand } from './commands/purge.js';
import { scanCommand } from './commands/scan.js';

// Both src/ and dist/ sit one level below package.json.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

const program = new Command();

program
  .name('mac-deep-clean')
  .description('CLI that cleans what other Mac cleaners miss')
  .version(version);

program
  .command('scan')
  .description('Scan your Mac and report reclaimable space')
  .option('-c, --category <name>', 'Only scan a specific category')
  .option('--deep', 'Include Electron app state folders (conversations, workspaces) — risky')
  .action(async (opts) => {
    await scanCommand(opts);
  });

program
  .command('clean')
  .description('Interactively clean caches and reclaim space')
  .option('--dry-run', 'Preview only — no files deleted')
  .option(
    '--risky',
    'Include risky categories and items (docker, APFS snapshots; Electron state also needs --deep)',
  )
  .option(
    '-y, --yes',
    'Skip prompts; selects only safe items unless --risky or --category is set (irreversible items need their own --category; pre-commit, Poetry, Deno and Android Studio caches, crash reports and .venv/venv are never auto-picked)',
  )
  .option('-c, --category <name>', 'Only clean a specific category')
  .option(
    '--deep',
    'Include Electron app state folders — needs --risky or --category electron, and with --yes only --category electron picks it',
  )
  .option(
    '--caches',
    'Only the caches on a fixed list, each one skipped while its app or tool runs; needs --yes or --dry-run',
  )
  .option('--json', 'With --caches: print what was removed, skipped and why as JSON')
  .action(async (opts) => {
    await (opts.caches || opts.json ? cleanCachesCommand(opts) : cleanCommand(opts));
  });

program
  .command('doctor')
  .description('Full system disk diagnostic with recommendations')
  .action(async () => {
    await doctorCommand();
  });

program
  .command('purge')
  .description('Find and delete project build artifacts (node_modules, .venv, target, Pods…)')
  .option('--dry-run', 'Preview only — no files deleted')
  .option('-y, --yes', 'Skip confirmation')
  .option('-p, --path <dir...>', 'Override search roots (default: ~/code, ~/Projects, ~/dev, …)')
  .option('-x, --exclude <dir...>', 'Never touch these dirs or anything inside them')
  .action(async (opts) => {
    await purgeCommand(opts);
  });

program
  .command('duplicates <path>')
  .description('Find duplicate files (read-only report, no deletion)')
  .option('--min-size <size>', 'Minimum file size (e.g. 1MB, 500K)', '1MB')
  .option('--top <n>', 'Show top N duplicate groups', '20')
  .action(async (path, opts) => {
    await duplicatesCommand(path, opts);
  });

program.parseAsync(process.argv).catch((err) => {
  // Ctrl+C at a prompt: inquirer rejects with this, and it is the user's choice, not a crash.
  if (err instanceof Error && err.name === 'ExitPromptError') {
    console.error('Cancelled.');
    process.exit(130);
    return;
  }
  console.error(err);
  process.exit(1);
});
