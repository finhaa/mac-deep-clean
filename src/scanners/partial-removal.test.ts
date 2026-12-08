import fsp from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// HOME is a throwaway folder before any module under test reads it: these tests really delete.
const h = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const nodePath = await import('node:path');
  const home = fs.mkdtempSync(nodePath.join(fs.realpathSync(os.tmpdir()), 'mdc-partial-home-'));
  process.env.HOME = home;
  return { home };
});

const spin = vi.hoisted(() => ({ succeeded: [] as string[], warned: [] as string[] }));
const purge = vi.hoisted(() => ({ results: [] as unknown[] }));

vi.mock('ora', () => {
  const spinner = {
    start: () => spinner,
    succeed: (text: string) => {
      spin.succeeded.push(text);
      return spinner;
    },
    warn: (text: string) => {
      spin.warned.push(text);
      return spinner;
    },
    fail: () => spinner,
  };
  return { default: () => spinner };
});
// purge is handed fixed temp fixtures, so it never walks anything.
vi.mock('./project-artifacts.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./project-artifacts.js')>();
  class FixedScanner {
    async scan() {
      return purge.results;
    }
  }
  return { ...actual, ProjectArtifactsScanner: FixedScanner };
});

import { purgeCommand } from '../commands/purge.js';
import type { ScanResult } from '../types.js';
import { clearDir, getSize } from '../utils/fs.js';
import { HOME } from '../utils/paths.js';
import { BrowserCacheScanner } from './browser-cache.js';
import { DiagnosticReportsScanner } from './diagnostic-reports.js';
import { IosSimulatorsScanner } from './ios-simulators.js';
import { LaunchAgentsScanner } from './launch-agents.js';
import { LogsScanner } from './logs.js';
import { TempFilesScanner } from './temp-files.js';
import { TrashScanner } from './trash.js';

const NOT_FULLY = 'not fully removed (some files may be gone)';
const MB = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const home = (...parts: string[]) => path.join(h.home, ...parts);
const locked: string[] = [];

async function write(file: string, bytes = MB): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, Buffer.alloc(bytes, 1));
}

// A folder nothing can be removed from. It is ours, but the chmod spy below refuses to change it,
// as the kernel does for another user's folder.
async function lockedDir(dir: string): Promise<void> {
  await write(path.join(dir, 'held.bin'), 64 * 1024);
  await fsp.chmod(dir, 0o555);
  locked.push(dir);
}

const item = (target: string, size: number): ScanResult => ({
  path: target,
  size,
  label: target,
  category: 'x',
  risk: 'safe',
});

const logged = () =>
  vi
    .mocked(console.log)
    .mock.calls.map((c) => c.join(' '))
    .join('\n');

const realChmod = fsp.chmod;

beforeEach(() => {
  expect(HOME).toBe(h.home);
  vi.spyOn(fsp, 'chmod').mockImplementation(async (target, mode) => {
    if (!locked.includes(String(target))) return realChmod(target, mode);
    throw Object.assign(new Error(`EPERM: operation not permitted, chmod '${target}'`), {
      code: 'EPERM',
    });
  });
  spin.succeeded.length = 0;
  spin.warned.length = 0;
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of locked.splice(0)) await fsp.chmod(dir, 0o755);
  for (const name of await fsp.readdir(h.home)) {
    await fsp.rm(home(name), { recursive: true, force: true });
  }
});

afterAll(async () => {
  await fsp.rm(h.home, { recursive: true, force: true });
});

describe('BaseScanner.clean when a delete fails part way', () => {
  it('counts only the item removed whole and reports the other without a number', async () => {
    const whole = home('whole');
    const broken = home('broken');
    await write(path.join(whole, 'a.bin'));
    await write(path.join(broken, 'a.bin'));
    await lockedDir(path.join(broken, 'locked'));

    const result = await new BrowserCacheScanner().clean([item(whole, 111), item(broken, 222)]);

    expect(result.freed).toBe(111);
    expect(result.incomplete).toBe(1);
    expect(result.errors).toEqual([expect.stringContaining(`${broken}: ${NOT_FULLY}: `)]);
    expect(result.errors[0]).toContain('EACCES');
  });

  it('books nothing for a folder it may not look into, which it did not remove', async () => {
    const parent = home('closed');
    await write(path.join(parent, 'entry'));
    await fsp.chmod(parent, 0o000);
    locked.push(parent);

    for (const scanner of [new BrowserCacheScanner(), new LaunchAgentsScanner()]) {
      const result = await scanner.clean([item(path.join(parent, 'entry'), MB)]);
      expect(result.freed).toBe(0);
      expect(result.errors).toHaveLength(1);
      // Nothing was touched, so nothing may be gone.
      expect(result.incomplete).toBeUndefined();
    }
  });

  it('does not say files may be gone for a single file it could not remove', async () => {
    const dir = home('agents');
    await lockedDir(dir);

    const result = await new LaunchAgentsScanner().clean([item(path.join(dir, 'held.bin'), 10)]);

    expect(result.freed).toBe(0);
    expect(result.incomplete).toBeUndefined();
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).not.toContain(NOT_FULLY);
  });

  it('still says nothing of a path the guard refuses', async () => {
    const result = await new BrowserCacheScanner().clean([item(home('Documents'), 10)]);
    expect(result.freed).toBe(0);
    expect(result.incomplete).toBeUndefined();
    expect(result.errors[0]).toContain('protected');
  });

  it('is passed on by a scanner that hands some items to the base clean', async () => {
    const derived = home('Library/Developer/Xcode/DerivedData');
    await lockedDir(path.join(derived, 'locked'));

    const result = await new IosSimulatorsScanner().clean([item(derived, 500)]);

    expect(result.freed).toBe(0);
    expect(result.incomplete).toBe(1);
  });
});

describe('emptying a folder when one child fails part way', () => {
  async function fixture(dir: string): Promise<number> {
    await write(path.join(dir, 'whole.bin'));
    await write(path.join(dir, 'broken', 'a.bin'));
    await lockedDir(path.join(dir, 'broken', 'locked'));
    return getSize(path.join(dir, 'whole.bin'));
  }

  it('clearDir counts only the child removed whole', async () => {
    const dir = home('Library/Logs');
    const wholeSize = await fixture(dir);

    const result = await clearDir(dir);

    expect(result.freed).toBe(wholeSize);
    expect(result.incomplete).toBe(1);
    expect(result.errors).toEqual([expect.stringContaining(NOT_FULLY)]);
  });

  it.each([
    ['trash', new TrashScanner()],
    ['logs', new LogsScanner()],
    ['diagnostic-reports', new DiagnosticReportsScanner()],
  ])('the %s scanner passes the count on', async (_name, scanner) => {
    const dir = home('folder');
    const wholeSize = await fixture(dir);

    const result = await scanner.clean([item(dir, 10 * MB)]);

    expect(result.freed).toBe(wholeSize);
    expect(result.incomplete).toBe(1);
  });
});

describe('TempFilesScanner.clean when find exits non-zero', () => {
  it('reports the temp folder as not fully removed, with no number', async () => {
    const dir = home('T');
    const file = path.join(dir, 'old.bin');
    await write(file);
    const old = new Date(Date.now() - 2 * DAY_MS);
    await fsp.utimes(file, old, old);
    const unreadable = path.join(dir, 'unreadable');
    await fsp.mkdir(unreadable);
    await fsp.chmod(unreadable, 0o000);
    locked.push(unreadable);

    const result = await new TempFilesScanner().clean([item(dir, MB)]);

    expect(result.freed).toBe(0);
    expect(result.incomplete).toBe(1);
    expect(result.errors).toEqual([expect.stringContaining(`${dir}: ${NOT_FULLY}: `)]);
  });
});

describe('purge when a delete fails part way', () => {
  async function artifacts(): Promise<{ whole: string; broken: string }> {
    const whole = home('code/a/node_modules');
    const broken = home('code/b/node_modules');
    await write(path.join(whole, 'a.bin'));
    await write(path.join(broken, 'a.bin'));
    await lockedDir(path.join(broken, 'locked'));
    return { whole, broken };
  }

  it('counts only the dir removed whole and names the other', async () => {
    const { whole, broken } = await artifacts();
    purge.results = [item(whole, 20 * MB), item(broken, 30 * MB)];

    await purgeCommand({ yes: true });

    expect(spin.warned).toEqual([`Freed 20.0 MB, 1 item(s) ${NOT_FULLY}`]);
    expect(logged()).toContain(`${broken}: ${NOT_FULLY}: `);
  });

  it('never claims "Freed 0 B" when the only delete failed part way', async () => {
    const { broken } = await artifacts();
    purge.results = [item(broken, 30 * MB)];

    await purgeCommand({ yes: true });

    expect(spin.warned).toEqual([`1 item(s) ${NOT_FULLY}`]);
    expect(spin.succeeded.join('\n')).not.toContain('Freed');
  });
});
