import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ScanResult } from '../types.js';
import { ServiceLogsScanner } from './service-logs.js';

const MB = 1024 * 1024;
let root: string;
let outside: string;
let scanner: ServiceLogsScanner;

async function scannedNames(): Promise<string[]> {
  return (await scanner.scan()).map((i) => path.basename(i.path));
}

function logItem(file: string): ScanResult {
  return { path: file, size: 11 * MB, label: 'log', category: 'service-logs', risk: 'safe' };
}

async function sizeOf(file: string): Promise<number> {
  return (await fsp.stat(file)).size;
}

beforeEach(async () => {
  root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'mdc-svclogs-')));
  outside = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'mdc-svclogs-out-')));
  await fsp.writeFile(path.join(root, 'postgresql@15.log'), Buffer.alloc(11 * MB));
  await fsp.writeFile(path.join(root, 'redis.log'), Buffer.alloc(MB));
  await fsp.mkdir(path.join(root, 'mongodb'));
  await fsp.writeFile(path.join(root, 'readonly.log'), Buffer.alloc(12 * MB));
  await fsp.chmod(path.join(root, 'readonly.log'), 0o444);
  await fsp.writeFile(path.join(outside, 'precious.db'), Buffer.alloc(12 * MB));
  scanner = new ServiceLogsScanner();
  scanner.roots = [root];
});

afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true });
  await fsp.rm(outside, { recursive: true, force: true });
});

describe('ServiceLogsScanner scan', () => {
  it('looks in the Homebrew log folder by default', () => {
    expect(new ServiceLogsScanner().roots).toEqual(['/opt/homebrew/var/log']);
  });

  it('reports only big regular files it can write, never a folder or a small log', async () => {
    const items = await scanner.scan();
    expect(items.map((i) => path.basename(i.path))).toEqual(['postgresql@15.log']);
    expect(items[0]?.size).toBe(11 * MB);
    expect(items[0]?.risk).toBe('safe');
    expect(items[0]?.irreversible).toBeUndefined();
  });

  it('leaves out a symlink to a big writable file, by the rule on links alone', async () => {
    await fsp.symlink(path.join(outside, 'precious.db'), path.join(root, 'link.log'));
    expect(await scannedNames()).toEqual(['postgresql@15.log']);
  });

  it('leaves out a file with a second hard link, since emptying it would empty the other name too', async () => {
    await fsp.link(path.join(outside, 'precious.db'), path.join(root, 'hard.log'));
    expect(await scannedNames()).toEqual(['postgresql@15.log']);
  });

  it('offers a log of exactly 10 MiB and not one a byte short', async () => {
    await fsp.writeFile(path.join(root, 'exact.log'), Buffer.alloc(10 * MB));
    await fsp.writeFile(path.join(root, 'short.log'), Buffer.alloc(10 * MB - 1));
    expect((await scannedNames()).sort()).toEqual(['exact.log', 'postgresql@15.log']);
  });
});

describe('ServiceLogsScanner clean', () => {
  it('empties the log in place so a service holding it open gives the space back', async () => {
    const log = path.join(root, 'postgresql@15.log');
    const held = await fsp.open(log, 'a');
    try {
      const { freed, errors } = await scanner.clean(await scanner.scan());
      expect(errors).toEqual([]);
      expect(freed).toBe(11 * MB);
      expect(await sizeOf(log)).toBe(0);
      await held.write('still writable\n');
      expect(await sizeOf(log)).toBeLessThan(100);
    } finally {
      await held.close();
    }
  });

  it('changes nothing on a dry run', async () => {
    const { freed, errors } = await scanner.clean(await scanner.scan(), true);
    expect(errors).toEqual([]);
    expect(freed).toBe(11 * MB);
    expect(await sizeOf(path.join(root, 'postgresql@15.log'))).toBe(11 * MB);
  });

  it.each([false, true])(
    'refuses an item that became a symlink after the scan and leaves its target alone (dryRun %s)',
    async (dryRun) => {
      const items = await scanner.scan();
      const log = path.join(root, 'postgresql@15.log');
      await fsp.rm(log);
      await fsp.symlink(path.join(outside, 'precious.db'), log);
      const { freed, errors } = await scanner.clean(items, dryRun);
      expect(freed).toBe(0);
      expect(errors).toHaveLength(1);
      expect(await sizeOf(path.join(outside, 'precious.db'))).toBe(12 * MB);
    },
  );

  it.each([false, true])(
    'refuses an item that became a hard link to another file after the scan (dryRun %s)',
    async (dryRun) => {
      const items = await scanner.scan();
      const log = path.join(root, 'postgresql@15.log');
      await fsp.rm(log);
      await fsp.link(path.join(outside, 'precious.db'), log);
      const { freed, errors } = await scanner.clean(items, dryRun);
      expect(freed).toBe(0);
      expect(errors).toHaveLength(1);
      expect(await sizeOf(path.join(outside, 'precious.db'))).toBe(12 * MB);
    },
  );

  it('refuses an item that became a folder after the scan', async () => {
    const items = await scanner.scan();
    const log = path.join(root, 'postgresql@15.log');
    await fsp.rm(log);
    await fsp.mkdir(log);
    const { freed, errors } = await scanner.clean(items, true);
    expect(freed).toBe(0);
    expect(errors).toHaveLength(1);
  });

  it.each([false, true])(
    'refuses an item that became a named pipe after the scan instead of waiting on it (dryRun %s)',
    async (dryRun) => {
      const items = await scanner.scan();
      const log = path.join(root, 'postgresql@15.log');
      await fsp.rm(log);
      execFileSync('mkfifo', [log]);
      const { freed, errors } = await scanner.clean(items, dryRun);
      expect(freed).toBe(0);
      expect(errors).toHaveLength(1);
    },
  );

  it('refuses an item that is gone', async () => {
    const { freed, errors } = await scanner.clean([logItem(path.join(root, 'vanished.log'))]);
    expect(freed).toBe(0);
    expect(errors).toHaveLength(1);
  });

  it('refuses a path inside a protected folder before it opens anything', async () => {
    const { freed, errors } = await scanner.clean([logItem('/usr/local/var/log/big.log')]);
    expect(freed).toBe(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('protected path');
  });
});
