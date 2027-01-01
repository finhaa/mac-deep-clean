import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bigBuffer } from '../testing/files.js';

// The real CLI in a child process whose stdin is not a terminal, the way a script, CI or an agent runs it.
// Only read-only commands and --dry-run run here, with HOME pointed at a throwaway folder.
const repo = fileURLToPath(new URL('../..', import.meta.url));
const SLOW = 120_000;
// Makes the piped stdin pass for a terminal, so that a real prompt opens and takes Ctrl+C from the pipe.
const FAKE_TERMINAL =
  'data:text/javascript,process.stdin.isTTY=true;process.stdin.setRawMode=()=>process.stdin';
let root: string;
let home: string;
let bin: string;

interface Run {
  code: unknown;
  stdout: string;
  stderr: string;
}

function cli(args: string[], interrupt?: string): Promise<Run> {
  if (args[0] === 'clean' || args[0] === 'purge') expect(args).toContain('--dry-run');
  const preload = interrupt ? ['--import', FAKE_TERMINAL] : [];
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [...preload, '--import', 'tsx', 'src/index.ts', ...args],
      {
        cwd: repo,
        env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, FORCE_COLOR: '0' },
        timeout: SLOW - 10_000,
      },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }),
    );
    if (!interrupt) return;
    let seen = '';
    let sent = false;
    child.stdout?.on('data', (chunk) => {
      seen += chunk;
      if (sent || !seen.includes(interrupt)) return;
      sent = true;
      child.stdin?.write('\u0003');
    });
  });
}

async function put(file: string, data: Buffer): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, data);
}

const cacheBlob = () => path.join(home, '.npm/_cacache/blob');
const moduleBlob = () => path.join(root, 'code/app/node_modules/pkg/blob');

beforeAll(async () => {
  root = await fsp.mkdtemp(path.join(fs.realpathSync(os.tmpdir()), 'mdc-notty-'));
  home = path.join(root, 'home');
  await put(path.join(home, '.npm/_cacache/blob'), bigBuffer());
  // An idle checkout, so that purge picks it whatever the machine lets ps and lsof read.
  const head = path.join(root, 'code/app/.git/HEAD');
  await put(head, Buffer.from('ref: refs/heads/main'));
  const longAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  await fsp.utimes(head, longAgo, longAgo);
  bin = path.join(root, 'bin');
  await fsp.mkdir(bin);
  // $PPID is the reader, which both lists must hold.
  await fsp.writeFile(path.join(bin, 'ps'), '#!/bin/sh\necho "$PPID node"\n', { mode: 0o755 });
  await fsp.writeFile(path.join(bin, 'lsof'), '#!/bin/sh\nprintf "p$PPID\\nfcwd\\nn/\\n"\n', {
    mode: 0o755,
  });
  await put(path.join(root, 'code/app/node_modules/pkg/blob'), bigBuffer());
});

afterAll(async () => {
  await fsp.rm(root, { recursive: true, force: true });
});

const noCrash = (run: Run) => {
  expect(run.stderr).not.toContain('ExitPromptError');
  expect(run.stderr).not.toMatch(/^\s+at /m);
};

describe('a command run without a terminal', () => {
  it(
    'purge --dry-run previews instead of dying on the selection prompt',
    async () => {
      const run = await cli(['purge', '--dry-run', '--path', path.join(root, 'code')]);
      noCrash(run);
      expect(run.code).toBe(0);
      // purge prints its summary through the spinner, which writes to stderr
      expect(run.stdout + run.stderr).toContain('(dry run)');
      expect(fs.existsSync(moduleBlob())).toBe(true);
    },
    SLOW,
  );

  it(
    'clean --dry-run previews instead of dying on the selection prompt',
    async () => {
      const run = await cli(['clean', '--dry-run', '--category', 'dev-cache']);
      noCrash(run);
      expect(run.code).toBe(0);
      expect(run.stdout).toContain('(dry run)');
      expect(fs.existsSync(cacheBlob())).toBe(true);
    },
    SLOW,
  );
});

describe('Ctrl+C at a prompt', () => {
  it.each([
    ['purge', 'Select dirs to delete', () => ['--path', path.join(root, 'code')]],
    ['clean', 'Select items from', () => ['--category', 'dev-cache']],
  ])(
    'ends %s with "Cancelled." and exit 130, with no stack trace',
    async (command, prompt, args) => {
      const run = await cli([command, '--dry-run', ...args()], prompt);
      noCrash(run);
      expect(run.stderr).toContain('Cancelled.');
      expect(run.code).toBe(130);
      expect(fs.existsSync(moduleBlob())).toBe(true);
      expect(fs.existsSync(cacheBlob())).toBe(true);
    },
    SLOW,
  );
});
