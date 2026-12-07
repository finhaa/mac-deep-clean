import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// HOME is a throwaway folder before paths.ts reads it: the scans never see the real home, and the cleans
// below really delete.
const h = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const nodePath = await import('node:path');
  const home = fs.mkdtempSync(nodePath.join(fs.realpathSync(os.tmpdir()), 'mdc-xdg-home-'));
  process.env.HOME = home;
  return { home };
});

vi.mock('ora', () => {
  const spinner = {
    start: () => spinner,
    succeed: () => spinner,
    warn: () => spinner,
    fail: () => spinner,
  };
  return { default: () => spinner };
});
vi.mock('@inquirer/prompts', () => ({ checkbox: vi.fn(), confirm: vi.fn() }));

import { checkbox, confirm } from '@inquirer/prompts';
import { cleanCommand } from '../commands/clean.js';
import { bigBuffer } from '../testing/files.js';
import { setTerminal } from '../testing/terminal.js';
import { HOME } from '../utils/paths.js';
import { DevCacheScanner } from './dev-cache.js';
import { ProjectArtifactsScanner } from './project-artifacts.js';
import { UserCacheScanner } from './user-cache.js';

const home = (...parts: string[]) => path.join(h.home, ...parts);
const UV = ['.cache/uv', 'Library/Caches/uv'];

async function cache(rel: string, data: Buffer = bigBuffer()): Promise<void> {
  await fsp.mkdir(home(rel), { recursive: true });
  await fsp.writeFile(home(rel, 'blob'), data);
}

const scanned = async () =>
  (await new DevCacheScanner().scan()).map((r) => ({ ...r, rel: path.relative(h.home, r.path) }));

beforeEach(async () => {
  expect(HOME).toBe(h.home);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  for (const name of await fsp.readdir(h.home)) {
    await fsp.rm(home(name), { recursive: true, force: true });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await fsp.rm(h.home, { recursive: true, force: true });
});

describe('the pre-commit cache under ~/.cache', () => {
  it('is offered as a safe, cleanable item', async () => {
    await cache('.cache/pre-commit');
    const [result] = await scanned();
    expect(result).toMatchObject({ rel: '.cache/pre-commit', risk: 'safe' });
    expect(result?.cleanable).toBeUndefined();
  });
});

describe('the uv cache', () => {
  it.each(UV)('lists %s with its size and the command that clears it', async (rel) => {
    await cache(rel);
    const [result] = await scanned();
    expect(result).toMatchObject({ rel, cleanable: false });
    expect(result?.size).toBeGreaterThan(10 * 1024 * 1024);
    expect(result?.label).toContain(`~/${rel}`);
    expect(result?.description).toContain('`uv cache clean`');
  });

  it('is left alone by the generic user-cache sweep', async () => {
    await cache('Library/Caches/uv', Buffer.alloc(51 * 1024 * 1024, 1));
    await cache('.cache/uv');
    expect(await new UserCacheScanner().scan()).toEqual([]);
  });

  it.each([
    ['--yes', { yes: true }],
    ['--yes --risky', { yes: true, risky: true }],
    ['--yes --category dev-cache', { yes: true, category: 'dev-cache' }],
    ['an interactive run that ticks every box', {}],
  ])('survives clean with %s, which does delete the other caches', async (_name, options) => {
    for (const rel of [...UV, '.npm/_cacache']) await cache(rel);
    setTerminal(true);
    const offered: string[] = [];
    vi.mocked(checkbox).mockImplementation((async ({
      choices,
    }: { choices: { name: string; value: number }[] }) => {
      offered.push(...choices.map((c) => c.name));
      return choices.map((c) => c.value);
    }) as never);
    vi.mocked(confirm).mockResolvedValue(true);

    await cleanCommand({ ...options, category: 'dev-cache' });

    expect(fs.existsSync(home('.npm/_cacache'))).toBe(false);
    for (const rel of UV) expect(fs.existsSync(home(rel, 'blob'))).toBe(true);
    expect(offered.filter((name) => name.includes('uv'))).toEqual([]);
  });

  it('holds nothing purge offers, even when the search root covers it', async () => {
    await cache('.cache/uv/archive-v0/pkg/node_modules');
    await cache('.cache/other/pkg/node_modules');
    const scanner = new ProjectArtifactsScanner();
    scanner.searchRoots = [home('.cache')];

    const found = (await scanner.scan()).map((r) => path.relative(h.home, r.path));

    expect(found).toEqual(['.cache/other/pkg/node_modules']);
  });
});

describe('dev caches whose files installs may share', () => {
  it.each(['Library/pnpm/store', '.pnpm-store', '.bun/install/cache'])(
    'marks the size of %s as an upper bound',
    async (rel) => {
      await cache(rel);
      const [result] = await scanned();
      expect(result).toMatchObject({ rel, atMost: true });
    },
  );

  it('marks nothing of the kind on a cache that shares nothing', async () => {
    await cache('.npm/_cacache');
    const [result] = await scanned();
    expect(result?.atMost).toBeFalsy();
  });
});

describe('a ~/.cache folder no scanner names', () => {
  // A generic sweep of ~/.cache would offer a relocated pnpm virtual store that a live worktree links to.
  it('is never offered, by the dev-cache scanner or the generic user-cache scanner', async () => {
    await cache('.cache/stack/pnpm-vstore/1153956716-some_branch');
    await cache('.cache/some-private-tool');
    expect([...(await scanned()), ...(await new UserCacheScanner().scan())]).toEqual([]);
  });
});
