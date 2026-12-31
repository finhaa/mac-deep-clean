import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Processes, isInUse, parseCommands, parseLsofNames } from './in-use.js';

const DAY = 24 * 60 * 60 * 1000;
const IDLE: Processes = { folders: ['/'], commands: ['/sbin/launchd'] };
const ARTIFACTS = ['node_modules', 'target'];

let root: string;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mdc-in-use-')));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function file(rel: string, daysAgo: number, text = ''): Promise<string> {
  const target = path.join(root, rel);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, text);
  const then = new Date(Date.now() - daysAgo * DAY);
  await fs.utimes(target, then, then);
  return target;
}

async function checkout(name: string, daysAgo: number): Promise<string> {
  for (const rel of ['HEAD', 'index', 'logs/HEAD']) await file(`${name}/.git/${rel}`, daysAgo);
  const packages = path.join(root, name, 'node_modules');
  await fs.mkdir(packages);
  return packages;
}

async function worktree(name: string, daysAgo: number, tree: string): Promise<void> {
  const gitDir = `${name}/.git/worktrees/wt`;
  for (const rel of ['HEAD', 'index', 'logs/HEAD']) await file(`${gitDir}/${rel}`, daysAgo);
  await file(`${gitDir}/gitdir`, daysAgo, `${tree}/.git\n`);
}

const inUse = (target: string, processes: Processes | null = IDLE) =>
  isInUse(target, processes, ARTIFACTS);

describe('isInUse by the age of a checkout', () => {
  it('is false for a checkout nobody touched for 8 days', async () => {
    expect(await inUse(await checkout('app', 8))).toBe(false);
  });

  it.each(['HEAD', 'index', 'logs/HEAD'])('is true when only .git/%s is new', async (rel) => {
    const packages = await checkout('app', 8);
    await file(`app/.git/${rel}`, 6);
    expect(await inUse(packages)).toBe(true);
  });

  it('finds the checkout above a package of a monorepo', async () => {
    await checkout('app', 1);
    const packages = path.join(root, 'app/packages/web/node_modules');
    await fs.mkdir(packages, { recursive: true });
    expect(await inUse(packages)).toBe(true);
  });

  it('is false for an old checkout without an index or a reflog', async () => {
    await file('app/.git/HEAD', 8);
    const packages = path.join(root, 'app/node_modules');
    await fs.mkdir(packages);
    expect(await inUse(packages)).toBe(false);
  });
});

describe('isInUse with linked worktrees', () => {
  it('is true when only a linked worktree changed', async () => {
    const packages = await checkout('app', 30);
    await worktree('app', 1, path.join(root, 'wt'));
    expect(await inUse(packages)).toBe(true);
  });

  it('is true when a process runs in an old linked worktree outside the checkout', async () => {
    const packages = await checkout('app', 30);
    await fs.mkdir(path.join(root, 'wt/api'), { recursive: true });
    await worktree('app', 30, path.join(root, 'wt'));
    expect(await inUse(packages)).toBe(false);
    const folders = [path.join(root, 'wt/api')];
    expect(await inUse(packages, { ...IDLE, folders })).toBe(true);
  });

  it('reads a worktree pointer that is relative', async () => {
    const packages = await checkout('app', 30);
    await fs.mkdir(path.join(root, 'wt'));
    await worktree('app', 30, '../../../../wt');
    expect(await inUse(packages, { ...IDLE, folders: [path.join(root, 'wt')] })).toBe(true);
  });

  it('ignores a worktree whose folder is gone and a stray file beside the worktrees', async () => {
    const packages = await checkout('app', 30);
    await worktree('app', 30, path.join(root, 'gone'));
    await file('app/.git/worktrees/.DS_Store', 0);
    expect(await inUse(packages)).toBe(false);
  });
});

describe('isInUse by running processes', () => {
  it.each(['', 'packages/web'])('is true for a process in the checkout, at "%s"', async (sub) => {
    const packages = await checkout('app', 30);
    const folders = [path.join(root, 'app', sub)];
    expect(await inUse(packages, { ...IDLE, folders })).toBe(true);
  });

  it('is true for a program started from the checkout by a process that sits elsewhere', async () => {
    const packages = await checkout('app', 30);
    const commands = [`node ${root}/app/dist/server.js --stdio`];
    expect(await inUse(packages, { ...IDLE, commands })).toBe(true);
  });

  it('is false for a process above the checkout or in a folder that only shares its first letters', async () => {
    const packages = await checkout('app', 30);
    const processes = {
      folders: [root, path.join(root, 'app-two')],
      commands: [`node ${root}/app-two/server.js`],
    };
    expect(await inUse(packages, processes)).toBe(false);
  });

  it('compares the real folder when the project is reached through a symlink', async () => {
    await checkout('app', 30);
    await fs.symlink(path.join(root, 'app'), path.join(root, 'link'));
    const folders = [path.join(root, 'app')];
    const target = path.join(root, 'link/node_modules');
    expect(await inUse(target, { ...IDLE, folders })).toBe(true);
    expect(await inUse(target)).toBe(false);
  });
});

describe('isInUse for a project without git', () => {
  it('is true when a file deep in the project is new, and false when all are old', async () => {
    await file('plain/package.json', 30);
    const packages = path.join(root, 'plain/node_modules');
    await fs.mkdir(packages);
    expect(await inUse(packages)).toBe(false);
    await file('plain/src/lib/a.ts', 2);
    expect(await inUse(packages)).toBe(true);
  });

  it('does not count the new files a build left in an artifact folder', async () => {
    await file('plain/package.json', 30);
    await file('plain/target/out.o', 0);
    await file('plain/node_modules/dep/index.js', 0);
    expect(await inUse(path.join(root, 'plain/node_modules'))).toBe(false);
  });

  it('still searches a project whose own folder is named like an artifact', async () => {
    await file('target/src/a.ts', 1);
    const packages = path.join(root, 'target/node_modules');
    await fs.mkdir(packages);
    expect(await inUse(packages)).toBe(true);
  });
});

describe('isInUse when something cannot be read', () => {
  it('is true without a process list', async () => {
    expect(await inUse(await checkout('app', 30), null)).toBe(true);
  });

  it('is true for a checkout without a HEAD', async () => {
    const packages = await checkout('app', 30);
    await fs.rm(path.join(root, 'app/.git/HEAD'));
    expect(await inUse(packages)).toBe(true);
  });

  it('is true when .git is a file, as in a linked worktree given as the search root', async () => {
    await file('linked/.git', 30, 'gitdir: /elsewhere');
    const packages = path.join(root, 'linked/node_modules');
    await fs.mkdir(packages);
    expect(await inUse(packages)).toBe(true);
  });

  it('is true when a worktree does not say where it is', async () => {
    const packages = await checkout('app', 30);
    await fs.mkdir(path.join(root, 'app/.git/worktrees/broken'), { recursive: true });
    expect(await inUse(packages)).toBe(true);
  });

  it('is true for a target that is gone', async () => {
    expect(await inUse(path.join(root, 'nothing/node_modules'))).toBe(true);
  });
});

describe('parseLsofNames', () => {
  it('takes the folders and leaves out the process and descriptor lines', () => {
    expect(parseLsofNames('p1\nfcwd\nn/\np22\nfcwd\nn/Users/me/code/app\n')).toEqual([
      '/',
      '/Users/me/code/app',
    ]);
  });

  it('leaves out a folder lsof was not allowed to read', () => {
    expect(parseLsofNames('p1\nfcwd\nncwd: Operation not permitted\n')).toEqual([]);
  });

  it('decodes what lsof escapes', () => {
    expect(parseLsofNames('n/code/c\\xc3\\xb3digo\n')).toEqual(['/code/código']);
    expect(parseLsofNames('n/code/a\\nb\n')).toEqual(['/code/a\nb']);
    expect(parseLsofNames('n/code/a\\\\x41\n')).toEqual(['/code/a\\x41']);
  });
});

describe('parseCommands', () => {
  it('leaves out the skipped processes and keeps the whole command of the rest', () => {
    const ps =
      '    1 /sbin/launchd\n  501 node /a/purge --path /b/\n12345 node /b/server.js -p 1\n';
    expect(parseCommands(ps, [501])).toEqual(['/sbin/launchd', 'node /b/server.js -p 1']);
  });
});
