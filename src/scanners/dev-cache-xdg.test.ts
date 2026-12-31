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
// Only the scanners that stay inside HOME: a clean of every category would also run the ones that act on
// the real machine.
vi.mock('./index.js', async () => {
  const { DevCacheScanner } = await import('./dev-cache.js');
  const { UserCacheScanner } = await import('./user-cache.js');
  return { getAllScanners: () => [new DevCacheScanner(), new UserCacheScanner()] };
});

import { checkbox, confirm } from '@inquirer/prompts';
import { cleanCommand } from '../commands/clean.js';
import { bigBuffer } from '../testing/files.js';
import { setTerminal } from '../testing/terminal.js';
import type { CleanOptions } from '../types.js';
import { HOME } from '../utils/paths.js';
import { DevCacheScanner } from './dev-cache.js';
import { ProjectArtifactsScanner } from './project-artifacts.js';
import { UserCacheScanner } from './user-cache.js';

type Choice = { name: string; value: number; checked: boolean };

const home = (...parts: string[]) => path.join(h.home, ...parts);
const UV = ['.cache/uv', 'Library/Caches/uv'];
const PRE_COMMIT = ['.cache/pre-commit', 'Library/Caches/pre-commit'];
const UNATTENDED = [
  ['--yes', { yes: true }],
  ['--yes --risky', { yes: true, risky: true }],
  ['--yes --category dev-cache', { yes: true, category: 'dev-cache' }],
] as const;

async function cache(rel: string, data: Buffer = bigBuffer()): Promise<void> {
  await fsp.mkdir(home(rel), { recursive: true });
  await fsp.writeFile(home(rel, 'blob'), data);
}

const scanned = async () =>
  (await new DevCacheScanner().scan()).map((r) => ({ ...r, rel: path.relative(h.home, r.path) }));

/** Runs clean at a terminal and ticks what `pick` keeps of each list. */
async function cleanTicking(
  options: CleanOptions,
  pick: (choice: Choice) => boolean,
): Promise<Choice[]> {
  const offered: Choice[] = [];
  setTerminal(true);
  vi.mocked(checkbox).mockImplementation((async ({ choices }: { choices: Choice[] }) => {
    offered.push(...choices);
    return choices.filter(pick).map((c) => c.value);
  }) as never);
  vi.mocked(confirm).mockResolvedValue(true);
  await cleanCommand(options);
  return offered;
}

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

describe('the pre-commit caches', () => {
  it.each(PRE_COMMIT)('offers %s for a pick by hand and says why', async (rel) => {
    await cache(rel);
    const [result] = await scanned();
    expect(result).toMatchObject({ rel, risk: 'moderate', byHand: true });
    expect(result?.description).toContain('patch* backups of unstaged changes');
    expect(result?.cleanable).toBeUndefined();
  });

  it.each(UNATTENDED)(
    'survive clean %s, which does delete the other caches',
    async (_name, options) => {
      for (const rel of [...PRE_COMMIT, '.npm/_cacache']) await cache(rel);

      await cleanCommand({ ...options });

      expect(fs.existsSync(home('.npm/_cacache'))).toBe(false);
      for (const rel of PRE_COMMIT) expect(fs.existsSync(home(rel, 'blob'))).toBe(true);
    },
  );

  it('start unticked in the interactive list', async () => {
    for (const rel of PRE_COMMIT) await cache(rel);

    const offered = await cleanTicking({}, (c) => c.checked);

    expect(offered.map((c) => c.checked)).toEqual([false, false]);
    for (const rel of PRE_COMMIT) expect(fs.existsSync(home(rel, 'blob'))).toBe(true);
  });

  it('are deleted when ticked by hand', async () => {
    for (const rel of PRE_COMMIT) await cache(rel);

    await cleanTicking({}, () => true);

    for (const rel of PRE_COMMIT) expect(fs.existsSync(home(rel))).toBe(false);
  });
});

describe('caches that hold more than a cache', () => {
  const KEPT = [
    ['Library/Caches/pypoetry', 'virtualenvs/app-py3.12', 'virtualenvs'],
    ['Library/Caches/deno', 'location_data/abc', 'localStorage'],
  ] as const;

  it.each(KEPT)('offers %s for a pick by hand and says why', async (rel, inside, why) => {
    await cache(path.join(rel, inside));
    const [result] = await scanned();
    expect(result).toMatchObject({ rel, risk: 'moderate', byHand: true });
    expect(result?.description).toContain(why);
  });

  it.each(UNATTENDED)('survive clean %s', async (_name, options) => {
    for (const [rel, inside] of KEPT) await cache(path.join(rel, inside));
    await cache('.npm/_cacache');

    await cleanCommand({ ...options });

    expect(fs.existsSync(home('.npm/_cacache'))).toBe(false);
    for (const [rel, inside] of KEPT) expect(fs.existsSync(home(rel, inside, 'blob'))).toBe(true);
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

  it.each([...UNATTENDED, ['an interactive run that ticks every box', {}] as const])(
    'survives clean with %s, which does delete the other caches',
    async (_name, options) => {
      for (const rel of [...UV, '.npm/_cacache']) await cache(rel);

      const offered = await cleanTicking({ ...options }, () => true);

      expect(fs.existsSync(home('.npm/_cacache'))).toBe(false);
      for (const rel of UV) expect(fs.existsSync(home(rel, 'blob'))).toBe(true);
      expect(offered.filter((c) => c.name.includes('uv'))).toEqual([]);
    },
  );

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

  it.each(['Library/pnpm/store', '.pnpm-store'])(
    'lists %s as not cleanable when projects link into its links folder',
    async (rel) => {
      await cache(`${rel}/v11/files`);
      await fsp.mkdir(home(rel, 'v11/links/x/1.0.0/h/node_modules'), { recursive: true });
      const [result] = await scanned();
      expect(result).toMatchObject({ rel, cleanable: false });
      expect(result?.description).toContain('`pnpm store prune`');
    },
  );

  it('checks only the pnpm stores for a links folder, so a Bun cache that has one stays cleanable', async () => {
    await cache('.bun/install/cache/v1');
    await fsp.mkdir(home('.bun/install/cache/v1/links'), { recursive: true });
    const [result] = await scanned();
    expect(result).toMatchObject({ rel: '.bun/install/cache', atMost: true });
    expect(result?.cleanable).toBeUndefined();
  });

  it('finds the links folder in any version folder of a store, not just the first', async () => {
    await cache('.pnpm-store/v10/files');
    await fsp.mkdir(home('.pnpm-store/v11/links'), { recursive: true });
    const [result] = await scanned();
    expect(result).toMatchObject({ rel: '.pnpm-store', cleanable: false });
  });

  it('keeps a pnpm store not cleanable whatever its version folder is called', async () => {
    await cache('.pnpm-store/v11-next/files');
    await fsp.mkdir(home('.pnpm-store/v11-next/links'), { recursive: true });
    const [result] = await scanned();
    expect(result).toMatchObject({ rel: '.pnpm-store', cleanable: false });
  });

  it('keeps a pnpm store with a links folder through clean --yes, which deletes the one without', async () => {
    await cache('Library/pnpm/store/v11/files');
    await fsp.mkdir(home('Library/pnpm/store/v11/links'), { recursive: true });
    await cache('.pnpm-store/v10/files');

    await cleanTicking({ yes: true, category: 'dev-cache' }, () => true);

    expect(fs.existsSync(home('Library/pnpm/store/v11/files/blob'))).toBe(true);
    expect(fs.existsSync(home('.pnpm-store'))).toBe(false);
  });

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
