import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

// HOME is read when paths.ts loads, so the scan never sees the real home folder or its search roots.
const HOME = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'mdc-overlap-home-'));
  process.env.HOME = home;
  return home;
});

// Every folder name a scanner could meet is present everywhere, so each scanner reports all it can.
const NAMES = vi.hoisted(() => [
  'Arc',
  'Google',
  'Chrome',
  'com.apple.Safari',
  'Firefox',
  'BraveSoftware',
  'Microsoft Edge',
  'JetBrains',
  'Homebrew',
  'pip',
  'pypoetry',
  'uv',
  'deno',
  'Yarn',
  'CocoaPods',
  'pre-commit',
  'Composer',
  'Bazel',
  'go-build',
  'ms-playwright',
  'ms-playwright-mcp',
  'Spotify',
  'com.apple.wallpaper',
  'com.apple.wallpaper.agent',
  'com.apple.mail',
  'SomeOtherApp',
]);

vi.mock('../utils/fs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/fs.js')>()),
  pathExists: vi.fn(async () => true),
  isDirectory: vi.fn(async () => true),
  canWriteDir: vi.fn(async () => true),
  canWriteFile: vi.fn(async () => true),
  ownerUid: vi.fn(async () => process.getuid?.()),
  canRemoveTree: vi.fn(async () => true),
  listDir: vi.fn(async () => NAMES),
  getSize: vi.fn(async () => 5 * 1024 ** 3),
  sizeExcluding: vi.fn(async () => 5 * 1024 ** 3),
  safeRemove: vi.fn(),
}));

vi.mock('../utils/exec.js', () => ({
  commandExists: vi.fn(async () => false),
  run: vi.fn(async () => ({ stdout: '', stderr: '', code: 1 })),
  asInvokingUser: (cmd: string) => cmd,
  shellQuote: (value: string) => `'${value}'`,
}));

import { getAllScanners } from './index.js';
import { OWNED_BY_OTHER_SCANNERS } from './logs.js';
import { TempFilesScanner } from './temp-files.js';

// These need the output of an external command, or a project found by `find`, which this world does not give them.
const EMPTY_IN_THIS_WORLD = [
  'apfs-snapshots',
  'docker',
  'git-tmp-packs',
  'homebrew',
  'launch-agents',
  'project-artifacts',
  'service-logs',
  'temp-files',
  'test-databases',
  'time-machine',
];

// Scanners that can emit an irreversible item in this world. A new one must be added here on purpose.
const IRREVERSIBLE_IN_THIS_WORLD = [
  'android',
  'electron',
  'ios-backups',
  'ios-simulators',
  'jetbrains',
  'music-creation',
  'screen-recording',
];

afterAll(() => {
  fs.rmSync(HOME, { recursive: true, force: true });
});

// Scanners that offer items in this world and were decided to be reversible: a cache, a log or a download that
// the app or the server makes again. A new scanner is in neither list until someone decides which one it is.
const REVERSIBLE_IN_THIS_WORLD = [
  'browser-cache',
  'containers',
  'dev-cache',
  'diagnostic-reports',
  'logs',
  'mail-downloads',
  'saved-app-state',
  'spotify',
  'system-cache',
  'trash',
  'user-cache',
  'wallpaper',
];

async function scanAll() {
  fs.mkdirSync(HOME, { recursive: true });
  const results: Array<{
    scanner: string;
    path: string;
    irreversible: boolean;
    cleanable: boolean;
  }> = [];
  for (const scanner of getAllScanners()) {
    // The temp dir holds this HOME, so trusting it, as macOS does a /var/folders one, would nest every item in it.
    if (scanner instanceof TempFilesScanner) scanner.trustedTempRoot = /(?!)/;
    for (const r of await scanner.scan({ deep: true })) {
      results.push({
        scanner: scanner.category,
        path: r.path,
        irreversible: r.irreversible === true,
        cleanable: r.cleanable !== false,
      });
    }
  }
  return results;
}

describe('every scanner together', () => {
  it('runs against a temp home folder, not the real one', () => {
    expect(HOME.startsWith(fs.realpathSync(os.tmpdir())) || HOME.startsWith(os.tmpdir())).toBe(
      true,
    );
    expect(os.homedir()).toBe(HOME);
  });

  it('has every scanner offer something, except the ones that need an external command', async () => {
    const offered = new Set((await scanAll()).map((e) => e.scanner));
    const silent = getAllScanners()
      .map((s) => s.category)
      .filter((category) => !offered.has(category))
      .sort();
    expect(silent).toEqual(EMPTY_IN_THIS_WORLD);
  });

  it('flags exactly the known scanners as irreversible', async () => {
    const flagged = [
      ...new Set((await scanAll()).filter((e) => e.irreversible).map((e) => e.scanner)),
    ].sort();
    expect(flagged).toEqual(IRREVERSIBLE_IN_THIS_WORLD);
  });

  it('has every scanner that offers something decided as irreversible or reversible', async () => {
    const offered = [...new Set((await scanAll()).map((e) => e.scanner))].sort();
    expect(offered).toEqual([...IRREVERSIBLE_IN_THIS_WORLD, ...REVERSIBLE_IN_THIS_WORLD].sort());
  });

  it('offers the uv cache to no scanner that could delete it or anything holding it', async () => {
    const uv = ['.cache/uv', 'Library/Caches/uv'].map((rel) => path.join(HOME, rel));
    const within = (dir: string, target: string) => target === dir || target.startsWith(`${dir}/`);

    const touching = (await scanAll())
      .filter((e) => uv.some((dir) => within(dir, e.path) || within(e.path, dir)))
      .map((e) => `${e.scanner}:${path.relative(HOME, e.path)}:${e.cleanable}`)
      .sort();

    expect(touching).toEqual(['dev-cache:.cache/uv:false', 'dev-cache:Library/Caches/uv:false']);
  });

  it('never offers the same path twice, nor a path inside another scanner target', async () => {
    const entries = await scanAll();

    const describeEntry = (e: { scanner: string; path: string }) =>
      `${e.scanner}:${path.relative(HOME, e.path)}`;
    const duplicates = entries
      .filter((e, i) => entries.findIndex((o) => o.path === e.path) !== i)
      .map(describeEntry);
    // Logs clears its folder except the children other scanners own, so those nest by design.
    const ownedByLogsParent = (a: { scanner: string; path: string }, b: { path: string }) =>
      a.scanner === 'logs' &&
      OWNED_BY_OTHER_SCANNERS.includes(path.relative(a.path, b.path).split(path.sep)[0] ?? '');
    const overlaps = entries.flatMap((a) =>
      entries
        .filter((b) => b.path.startsWith(`${a.path}/`) && !ownedByLogsParent(a, b))
        .map((b) => `${describeEntry(a)} contains ${describeEntry(b)}`),
    );
    expect(duplicates).toEqual([]);
    expect(overlaps).toEqual([]);
  });
});
