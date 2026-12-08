import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ServiceLogsScanner } from './service-logs.js';

const MB = 1024 * 1024;
let root: string;
let scanner: ServiceLogsScanner;

beforeEach(async () => {
  root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'mdc-svclogs-')));
  await fsp.writeFile(path.join(root, 'postgresql@15.log'), Buffer.alloc(11 * MB));
  await fsp.writeFile(path.join(root, 'redis.log'), Buffer.alloc(MB));
  await fsp.mkdir(path.join(root, 'mongodb'));
  await fsp.writeFile(path.join(root, 'elsewhere.log'), Buffer.alloc(12 * MB));
  await fsp.symlink(path.join(root, 'elsewhere.log'), path.join(root, 'link.log'));
  await fsp.chmod(path.join(root, 'elsewhere.log'), 0o444);
  scanner = new ServiceLogsScanner();
  scanner.roots = [root];
});

afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true });
});

describe('ServiceLogsScanner', () => {
  it('reports only big regular files it can write, never a folder, a symlink or a small log', async () => {
    const items = await scanner.scan();
    expect(items.map((i) => path.basename(i.path))).toEqual(['postgresql@15.log']);
    expect(items[0]?.size).toBe(11 * MB);
    expect(items[0]?.risk).toBe('safe');
    expect(items[0]?.irreversible).toBeUndefined();
  });

  it('empties the log in place so a service holding it open gives the space back', async () => {
    const log = path.join(root, 'postgresql@15.log');
    const held = await fsp.open(log, 'a');
    try {
      const { freed, errors } = await scanner.clean(await scanner.scan());
      expect(errors).toEqual([]);
      expect(freed).toBe(11 * MB);
      expect((await fsp.stat(log)).size).toBe(0);
      await held.write('still writable\n');
      expect((await fsp.stat(log)).size).toBeLessThan(100);
    } finally {
      await held.close();
    }
  });

  it('changes nothing on a dry run', async () => {
    const { freed } = await scanner.clean(await scanner.scan(), true);
    expect(freed).toBe(11 * MB);
    expect((await fsp.stat(path.join(root, 'postgresql@15.log'))).size).toBe(11 * MB);
  });

  it('refuses an item that became a symlink after the scan', async () => {
    const items = await scanner.scan();
    const log = path.join(root, 'postgresql@15.log');
    await fsp.rm(log);
    await fsp.symlink(path.join(root, 'redis.log'), log);
    const { freed, errors } = await scanner.clean(items);
    expect(freed).toBe(0);
    expect(errors).toHaveLength(1);
    expect((await fsp.stat(path.join(root, 'redis.log'))).size).toBe(MB);
  });
});
