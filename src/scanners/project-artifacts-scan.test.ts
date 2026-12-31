import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MB, bigBuffer } from '../testing/files.js';

const sizes = vi.hoisted(() => new Map<string, number>());

vi.mock('../utils/fs.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/fs.js')>();
  return { ...actual, getSize: async (p: string) => sizes.get(p) ?? actual.getSize(p) };
});

import { ProjectArtifactsScanner } from './project-artifacts.js';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'mdc-scan-'));
});

afterEach(async () => {
  sizes.clear();
  await fs.rm(root, { recursive: true, force: true });
});

async function artifact(dir: string): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'blob.bin'), bigBuffer());
  return dir;
}

function scanner(searchRoot: string): ProjectArtifactsScanner {
  const s = new ProjectArtifactsScanner();
  s.searchRoots = [searchRoot];
  s.protectedDirs = [];
  return s;
}

describe('ProjectArtifactsScanner.scan with hostile directory names', () => {
  it('never offers a sibling project or an outside path forged by a newline in a name', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'mdc-outside-'));
    try {
      const outsideArtifact = await artifact(path.join(outside, 'node_modules'));
      await fs.mkdir(path.join(root, 'sibling-project/src'), { recursive: true });
      // The search root itself carries the forged line, so the walk depth does not depend on how deep the OS temp dir is.
      const hostileRoot = path.join(root, `evil\n${outside}`);
      const hostile = await artifact(path.join(hostileRoot, 'node_modules'));

      const paths = (await scanner(hostileRoot).scan()).map((r) => r.path);

      expect(paths).toContain(hostile);
      expect(paths).not.toContain(path.join(root, 'evil'));
      expect(paths).not.toContain(outsideArtifact);
      expect(paths).not.toContain(path.join(root, 'sibling-project'));
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('scans a search root whose name has quotes, a dollar sign and spaces', async () => {
    const odd = path.join(root, 'my "odd" $HOME `dir`');
    const found = await artifact(path.join(odd, 'p/node_modules'));

    const paths = (await scanner(odd).scan()).map((r) => r.path);

    expect(paths).toEqual([found]);
  });
});

describe('ProjectArtifactsScanner.scan labels', () => {
  it('labels a result outside HOME with its own path, not a climb out of ~', async () => {
    const found = await artifact(path.join(root, 'p/node_modules'));

    const [result] = await scanner(root).scan();

    expect(result?.path).toBe(found);
    expect(result?.label).toBe(found);
  });
});

describe('ProjectArtifactsScanner.scan default self-protect', () => {
  it('never offers the node_modules of the tool it is running from', async () => {
    const repoRoot = path.resolve(import.meta.dirname, '../..');
    const own = path.join(repoRoot, 'node_modules');
    const s = new ProjectArtifactsScanner();
    s.searchRoots = [repoRoot];

    const paths = (await s.scan()).map((r) => r.path);

    expect(paths).not.toContain(own);
  });
});

describe('ProjectArtifactsScanner.scan default self-protect wiring', () => {
  it("protects the running tool's node_modules when no protectedDirs are injected", async () => {
    const pkg = path.join(root, 'tool');
    await fs.mkdir(path.join(pkg, 'dist'), { recursive: true });
    await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: 'mac-deep-clean' }));
    const own = await artifact(path.join(pkg, 'node_modules'));
    const other = await artifact(path.join(root, 'other/node_modules'));
    const s = new ProjectArtifactsScanner();
    s.searchRoots = [root];
    s.ownDir = path.join(pkg, 'dist');

    const paths = (await s.scan()).map((r) => r.path);

    expect(paths).toContain(other);
    expect(paths).not.toContain(own);
  });
});

describe('ProjectArtifactsScanner.scan filters', () => {
  it('skips artifacts inside a linked git worktree but keeps the main checkout', async () => {
    const main = await artifact(path.join(root, 'main/node_modules'));
    await fs.mkdir(path.join(root, 'main/.git'), { recursive: true });
    await artifact(path.join(root, 'linked/node_modules'));
    await fs.writeFile(path.join(root, 'linked/.git'), 'gitdir: ../main/.git/worktrees/linked');

    const paths = (await scanner(root).scan()).map((r) => r.path);

    expect(paths).toEqual([main]);
  });

  it('offers target and Pods only next to their project file', async () => {
    const rust = await artifact(path.join(root, 'rust/target'));
    await fs.writeFile(path.join(root, 'rust/Cargo.toml'), '[package]');
    await artifact(path.join(root, 'plain/target'));
    const pods = await artifact(path.join(root, 'ios/Pods'));
    await fs.writeFile(path.join(root, 'ios/Podfile'), '');
    await artifact(path.join(root, 'stray/Pods'));

    const paths = (await scanner(root).scan()).map((r) => r.path).sort();

    expect(paths).toEqual([pods, rust].sort());
  });

  it('finds an artifact however deep it sits below the search root, and nothing inside it', async () => {
    const deep = await artifact(path.join(root, 'rd/app/App/core/analytics/api/node_modules'));
    await artifact(path.join(deep, 'dep/node_modules'));
    expect((await scanner(root).scan()).map((r) => r.path)).toEqual([deep]);
  });

  it('never offers a node_modules inside a pnpm store, which installed projects link into', async () => {
    const project = await artifact(path.join(root, 'parse/node_modules'));
    const store = path.join(root, 'parse/.pnpm-store/v11');
    await fs.mkdir(path.join(store, 'files/00'), { recursive: true });
    await artifact(path.join(store, 'links/@/exceljs/4.4.0/34c81171/node_modules'));
    await artifact(path.join(root, 'cache/pnpm/store/v10/files'));
    await artifact(path.join(root, 'cache/pnpm/store/v10/links/x/1.0.0/h/node_modules'));

    expect((await scanner(root).scan()).map((r) => r.path)).toEqual([project]);
  });

  it('never offers a store node_modules when the search root is inside the store', async () => {
    const links = path.join(root, 'store/v11/links');
    await fs.mkdir(path.join(root, 'store/v11/files'), { recursive: true });
    await artifact(path.join(links, 'x/1.0.0/h/node_modules'));
    expect(await scanner(links).scan()).toEqual([]);
  });

  it('still offers a node_modules below a folder named like a store version that holds no files dir', async () => {
    const api = await artifact(path.join(root, 'api/v2/node_modules'));
    expect((await scanner(root).scan()).map((r) => r.path)).toEqual([api]);
  });

  it('still offers a node_modules beside a files dir in a folder not named like a store version', async () => {
    const found: string[] = [];
    for (const name of ['site', 'v2-api', 'xv2', 'vendor', 'x2']) {
      await fs.mkdir(path.join(root, name, 'files'), { recursive: true });
      found.push(await artifact(path.join(root, name, 'node_modules')));
    }
    expect((await scanner(root).scan()).map((r) => r.path).sort()).toEqual(found.sort());
  });

  it('never looks inside a .git folder', async () => {
    await artifact(path.join(root, 'repo/.git/node_modules'));
    expect(await scanner(root).scan()).toEqual([]);
  });

  it('skips an artifact of 9 MB, just under the floor', async () => {
    await fs.mkdir(path.join(root, 'nine/node_modules'), { recursive: true });
    await fs.writeFile(path.join(root, 'nine/node_modules/blob.bin'), Buffer.alloc(9 * MB, 1));
    expect(await scanner(root).scan()).toEqual([]);
  });

  it('draws the 10 MB line at the byte', async () => {
    for (const [name, size] of [
      ['below', 10 * MB - 1],
      ['at', 10 * MB],
      ['above', 10 * MB + 1],
    ] as const) {
      const dir = path.join(root, name, 'node_modules');
      await fs.mkdir(dir, { recursive: true });
      sizes.set(dir, size);
    }
    const paths = (await scanner(root).scan()).map((r) => path.relative(root, r.path));
    expect(paths).toEqual(['above/node_modules', 'at/node_modules']);
  });

  it('skips artifacts smaller than 10 MB', async () => {
    await fs.mkdir(path.join(root, 'small/node_modules'), { recursive: true });
    await fs.writeFile(path.join(root, 'small/node_modules/f'), 'tiny');
    expect(await scanner(root).scan()).toEqual([]);
  });
});

describe('ProjectArtifactsScanner.scan sizes a delete may not return in full', () => {
  it('marks node_modules and virtualenvs, whose files a package store may share, and nothing else', async () => {
    for (const dir of ['js/node_modules', 'py/.venv', 'old/venv', 'rust/target', 'web/.next']) {
      await artifact(path.join(root, dir));
    }
    await fs.writeFile(path.join(root, 'rust/Cargo.toml'), '[package]');

    const marked = (await scanner(root).scan())
      .map((r) => `${path.relative(root, r.path)}:${Boolean(r.atMost)}`)
      .sort();

    expect(marked).toEqual([
      'js/node_modules:true',
      'old/venv:true',
      'py/.venv:true',
      'rust/target:false',
      'web/.next:false',
    ]);
  });
});

describe('ProjectArtifactsScanner.scan with projects in use', () => {
  async function idleCheckout(name: string): Promise<string> {
    const found = await artifact(path.join(root, name, 'node_modules'));
    const head = path.join(root, name, '.git/HEAD');
    await fs.mkdir(path.dirname(head), { recursive: true });
    await fs.writeFile(head, '');
    const monthAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    await fs.utimes(head, monthAgo, monthAgo);
    return found;
  }

  it('leaves the packages of a project in use to a manual pick, and only those', async () => {
    const busy = await idleCheckout('busy');
    const idle = await idleCheckout('idle');
    const s = scanner(root);
    s.readProcesses = async () => ({
      folders: [await fs.realpath(path.join(root, 'busy'))],
      commands: [],
    });

    const byHand = new Map((await s.scan()).map((r) => [r.path, Boolean(r.byHand)]));

    expect(byHand).toEqual(
      new Map([
        [busy, true],
        [idle, false],
      ]),
    );
  });

  it('leaves everything to a manual pick when the processes cannot be read', async () => {
    await idleCheckout('idle');
    const s = scanner(root);
    s.readProcesses = async () => null;
    expect((await s.scan()).map((r) => r.byHand)).toEqual([true]);
  });
});
