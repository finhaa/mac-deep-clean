import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CACHES } from '../utils/cache-list.js';
import type { Running } from '../utils/in-use.js';
import { cleanCaches, cleanCachesCommand, whyInUse } from './clean-caches.js';

const IDLE: Running = { open: ['/dev/null'], commands: ['/sbin/launchd'] };
const SLACK = 'Library/Application Support/Slack';
const SLACK_CACHE = `${SLACK}/Cache`;
const NPM = '.npm/_cacache';

let home: string;

beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mdc-caches-')));
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  await fs.rm(home, { recursive: true, force: true });
});

async function fill(rel: string): Promise<string> {
  const dir = path.join(home, rel);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'data'), Buffer.alloc(2 * 1024 * 1024, 1));
  return dir;
}

const exists = (dir: string) =>
  fs.lstat(dir).then(
    () => true,
    () => false,
  );

const clean = (running: Running | null = IDLE, dryRun = false) =>
  cleanCaches(home, dryRun, async () => running);

const entry = (rel: string) => {
  const found = CACHES.find((cache) => cache.path === rel);
  if (!found) throw new Error(`${rel} is not on the list`);
  return found;
};

describe('cleanCaches', () => {
  it('removes a listed cache and leaves what lies beside it', async () => {
    const cache = await fill(SLACK_CACHE);
    const kept = [
      await fill(`${SLACK}/blob_storage`),
      await fill(`${SLACK}/logs`),
      await fill('Library/Caches/some.unknown.app'),
      await fill('Library/Caches/pypoetry/virtualenvs/app-py3.12'),
    ];
    const report = await clean();
    expect(report.removed.map((item) => item.path)).toEqual([cache]);
    expect(report.freed).toBeGreaterThanOrEqual(2 * 1024 * 1024);
    expect(await exists(cache)).toBe(false);
    for (const dir of kept) expect(await exists(dir), dir).toBe(true);
  });

  it('removes nothing in a dry run and reports the same folder', async () => {
    const cache = await fill(NPM);
    const report = await clean(IDLE, true);
    expect(report).toMatchObject({ dryRun: true, removed: [{ path: cache }], failed: [] });
    expect(await exists(cache)).toBe(true);
  });

  it('skips everything when the running processes cannot be read', async () => {
    const caches = [await fill(SLACK_CACHE), await fill(NPM)];
    const report = await clean(null);
    expect(report.removed).toEqual([]);
    expect(report.skipped).toHaveLength(2);
    for (const dir of caches) expect(await exists(dir)).toBe(true);
  });

  it('keeps the cache of an app that opened during the run', async () => {
    const first = await fill(SLACK_CACHE);
    const second = await fill(NPM);
    const read = vi
      .fn<() => Promise<Running | null>>()
      .mockResolvedValueOnce(IDLE)
      .mockResolvedValue({ ...IDLE, commands: ['npm install'] });
    const report = await cleanCaches(home, false, read);
    expect(report.removed.map((item) => item.path)).toEqual([first]);
    expect(report.skipped.map((item) => item.path)).toEqual([second]);
    expect(await exists(second)).toBe(true);
  });

  it('skips a cache that is a symlink, and its target stays whole', async () => {
    const elsewhere = await fill('elsewhere');
    await fs.mkdir(path.join(home, SLACK), { recursive: true });
    await fs.symlink(elsewhere, path.join(home, SLACK_CACHE));
    const report = await clean();
    expect(report.removed).toEqual([]);
    expect(report.skipped).toHaveLength(1);
    expect(await exists(path.join(elsewhere, 'data'))).toBe(true);
  });

  it('skips a cache below a folder that is a symlink', async () => {
    await fill('elsewhere/_cacache');
    await fs.symlink(path.join(home, 'elsewhere'), path.join(home, '.npm'));
    const report = await clean();
    expect(report.removed).toEqual([]);
    expect(await exists(path.join(home, 'elsewhere/_cacache/data'))).toBe(true);
  });

  it('does not follow a folder swapped for a symlink after the process check', async () => {
    const cache = await fill(NPM);
    const elsewhere = await fill('elsewhere/_cacache');
    const swap = async () => {
      await fs.rm(path.dirname(cache), { recursive: true });
      await fs.symlink(path.dirname(elsewhere), path.dirname(cache));
      return IDLE;
    };
    const report = await cleanCaches(home, false, swap);
    expect(report.removed).toEqual([]);
    expect(report.failed).toHaveLength(1);
    expect(await exists(path.join(elsewhere, 'data'))).toBe(true);
  });

  it('removes a hard-linked file without changing its other name', async () => {
    const cache = await fill(NPM);
    const project = path.join(home, 'project-file');
    await fs.link(path.join(cache, 'data'), project);
    await clean();
    expect(await exists(cache)).toBe(false);
    expect((await fs.stat(project)).size).toBe(2 * 1024 * 1024);
  });
});

describe('whyInUse', () => {
  const why = (rel: string, running: Partial<Running>) =>
    whyInUse(entry(rel), ['/Users/me', '/home-link'], { ...IDLE, ...running });

  it('is null when nothing that runs has to do with the cache', () => {
    expect(why(SLACK_CACHE, {})).toBeNull();
    expect(why(NPM, {})).toBeNull();
  });

  it.each([
    ['a file in the cache', `/Users/me/${SLACK_CACHE}/f_1`],
    ['a file elsewhere in the data of the app', `/Users/me/${SLACK}/Local Storage/leveldb/LOCK`],
    ['a program of the app bundle', '/Applications/Slack.app/Contents/Frameworks/x.dylib'],
  ])('sees a running app by %s', (_, file) => {
    expect(why(SLACK_CACHE, { open: [file] })).not.toBeNull();
  });

  it('sees an app by its helper process', () => {
    const helper = '/Applications/Slack.app/Contents/Frameworks/Slack Helper --type=gpu';
    expect(why(SLACK_CACHE, { commands: [helper] })).not.toBeNull();
  });

  it('does not take an app for another one whose folder only starts the same', () => {
    expect(why(SLACK_CACHE, { open: [`/Users/me/${SLACK} Beta/LOCK`] })).toBeNull();
    expect(why(SLACK_CACHE, { open: ['/Applications/NotSlack.app/Contents/x'] })).toBeNull();
  });

  it.each(['/Users/me', '/home-link'])('sees a program started from the cache below %s', (at) => {
    const command = `node ${at}/Library/Caches/pnpm/dlx/abc/node_modules/x/cli.js`;
    expect(why('Library/Caches/pnpm', { commands: [command] })).not.toBeNull();
  });

  it.each([
    [NPM, 'npm install'],
    [NPM, 'node /opt/homebrew/lib/node_modules/npm/bin/npm-cli.js ci'],
    [NPM, 'npm exec some-server'],
    ['Library/Caches/pnpm', 'node /Users/me/.cache/corepack/v1/pnpm/10.34.7/bin/pnpm.cjs i'],
    ['Library/Caches/pip', '/usr/bin/python3 -m pip install x'],
    ['Library/Caches/pip', '/opt/homebrew/bin/pip3.12 install x'],
    ['.cargo/registry/src', '/Users/me/.cargo/bin/cargo build'],
    ['go/pkg/mod/cache', '/usr/local/go/bin/go test ./...'],
    ['.gradle/caches', '/usr/bin/java -cp x org.gradle.launcher.daemon.bootstrap.GradleDaemon 8.9'],
  ])('sees the package manager of %s in "%s"', (rel, command) => {
    expect(why(rel, { commands: [command] })).toBe('its package manager is running');
  });

  it.each([
    [NPM, 'node /Users/me/code/npmlog/server.js'],
    ['go/pkg/mod/cache', '/usr/bin/mongod --config x'],
    ['Library/Caches/CocoaPods', '/usr/libexec/podcasts-agent'],
  ])('does not take another program for the one of %s: "%s"', (rel, command) => {
    expect(why(rel, { commands: [command] })).toBeNull();
  });
});

describe('cleanCachesCommand', () => {
  it.each([
    ['a delete failed', [{ path: '/c', error: 'boom' }], 1],
    ['nothing failed', [], undefined],
  ])('still prints the report and sets the exit status when %s', async (_, failed, code) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const report = { dryRun: false, freed: 0, removed: [], skipped: [], failed };
    await cleanCachesCommand({ caches: true, yes: true, json: true }, async () => report);
    expect(process.exitCode).toBe(code);
    expect(JSON.parse(log.mock.calls[0]?.[0])).toEqual(report);
  });

  it.each([
    [{ json: true, yes: true }],
    [{ caches: true }],
    [{ caches: true, yes: true, risky: true }],
    [{ caches: true, yes: true, deep: true }],
    [{ caches: true, yes: true, category: 'electron' }],
  ])('refuses %j and says so', async (options) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await cleanCachesCommand(options);
    expect(process.exitCode).toBe(1);
    expect(error).toHaveBeenCalledOnce();
    expect(log).not.toHaveBeenCalled();
  });
});
