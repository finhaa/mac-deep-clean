import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  canWriteFile,
  clearDir,
  getSize,
  isDirectory,
  listDir,
  pathExists,
  resolveDeletionTarget,
  safeRemove,
  sizeExcluding,
} from './fs.js';
import { IncompleteRemovalError } from './removal.js';
import { flushWarnings } from './warnings.js';

let root: string;

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mdc-fs-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  execFileSync('chmod', ['-R', 'u+rwx', root]);
  await fsp.rm(root, { recursive: true, force: true });
});

describe('getSize with a hostile directory name', () => {
  it('measures a directory whose name holds quotes, $() and backticks without running any of it', async () => {
    const dir = path.join(root, 'it\'s "x" $(touch pwned) `touch pwned2`');
    await fsp.mkdir(dir);
    await fsp.writeFile(path.join(dir, 'f'), Buffer.alloc(8192));
    // an injected `touch` runs in the current directory, so it is one this test made and knows is empty
    const cwd = process.cwd();
    process.chdir(root);
    try {
      expect(await getSize(dir)).toBeGreaterThanOrEqual(8192);
    } finally {
      process.chdir(cwd);
    }
    expect(await pathExists(path.join(root, 'pwned'))).toBe(false);
    expect(await pathExists(path.join(root, 'pwned2'))).toBe(false);
  });
});

describe('a symlinked parent component', () => {
  it('cannot lead safeRemove into a protected path', async () => {
    await fsp.symlink('/usr', path.join(root, 'link'));
    const rm = vi.spyOn(fsp, 'rm').mockResolvedValue();
    await expect(safeRemove(path.join(root, 'link', 'bin'))).rejects.toThrow(/protected/);
    expect(rm).not.toHaveBeenCalled();
  });

  it('cannot lead clearDir into a protected path', async () => {
    await fsp.symlink('/usr', path.join(root, 'link'));
    const rm = vi.spyOn(fsp, 'rm').mockResolvedValue();
    const { freed, errors } = await clearDir(path.join(root, 'link', 'bin'));
    expect(freed).toBe(0);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.every((e) => e.includes('protected'))).toBe(true);
    expect(rm).not.toHaveBeenCalled();
  });

  it('still removes a symlinked leaf as a link and leaves its target alone', async () => {
    const outside = path.join(root, 'outside');
    await fsp.mkdir(outside);
    await fsp.writeFile(path.join(outside, 'keep'), 'x');
    await fsp.symlink(outside, path.join(root, 'leaf'));
    await safeRemove(path.join(root, 'leaf'));
    expect(await pathExists(path.join(root, 'leaf'))).toBe(false);
    expect(await pathExists(path.join(outside, 'keep'))).toBe(true);
  });
});

describe('clearDir', () => {
  it('removes every child and keeps the directory', async () => {
    await fsp.writeFile(path.join(root, 'a'), 'x');
    await fsp.mkdir(path.join(root, 'b'));
    await fsp.writeFile(path.join(root, 'b', 'c'), 'x');
    expect((await clearDir(root)).errors).toEqual([]);
    expect(await fsp.readdir(root)).toEqual([]);
  });

  it('returns an error for each child it could not remove and still clears the rest', async () => {
    await fsp.writeFile(path.join(root, 'locked'), 'x');
    await fsp.writeFile(path.join(root, 'free'), 'x');
    const realRm = fsp.rm.bind(fsp);
    vi.spyOn(fsp, 'rm').mockImplementation(async (target, options) => {
      if (String(target).endsWith('locked')) throw new Error('EACCES: permission denied');
      return realRm(target, options);
    });
    const { errors } = await clearDir(root);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('locked');
    expect(errors[0]).toContain('EACCES');
    expect(await fsp.readdir(root)).toEqual(['locked']);
  });

  it('keeps the named children and reports the bytes of the ones it removed', async () => {
    await fsp.writeFile(path.join(root, 'keep'), Buffer.alloc(300 * 1024));
    await fsp.writeFile(path.join(root, 'drop'), Buffer.alloc(500 * 1024));
    const { freed, errors } = await clearDir(root, ['keep']);
    expect(errors).toEqual([]);
    expect(freed).toBeGreaterThan(400 * 1024);
    expect(freed).toBeLessThan(600 * 1024);
    expect(await fsp.readdir(root)).toEqual(['keep']);
  });

  it('does not count a child as freed when removal reports success but it is still there', async () => {
    await fsp.writeFile(path.join(root, 'stuck'), Buffer.alloc(300 * 1024));
    vi.spyOn(fsp, 'rm').mockImplementation(async () => {});
    const { freed, errors } = await clearDir(root);
    expect(freed).toBe(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('still exists');
  });
});

describe('pathExists, isDirectory and listDir', () => {
  it('tell files, directories, symlinks and missing paths apart', async () => {
    await fsp.writeFile(path.join(root, 'file'), 'x');
    await fsp.mkdir(path.join(root, 'dir'));
    await fsp.symlink(path.join(root, 'dir'), path.join(root, 'link'));
    expect(await pathExists(path.join(root, 'file'))).toBe(true);
    expect(await pathExists(path.join(root, 'link'))).toBe(true);
    expect(await pathExists(path.join(root, 'missing'))).toBe(false);
    expect(await isDirectory(path.join(root, 'dir'))).toBe(true);
    expect(await isDirectory(path.join(root, 'link'))).toBe(false);
    expect(await isDirectory(path.join(root, 'file'))).toBe(false);
    expect((await listDir(root)).sort()).toEqual(['dir', 'file', 'link']);
    expect(await listDir(path.join(root, 'missing'))).toEqual([]);
  });
});

describe('getSize', () => {
  it('is the byte size of a file, 0 for a symlink or a missing path, and the disk usage of a directory', async () => {
    await fsp.writeFile(path.join(root, 'file'), Buffer.alloc(1234));
    await fsp.mkdir(path.join(root, 'dir'));
    await fsp.writeFile(path.join(root, 'dir', 'big'), Buffer.alloc(300 * 1024));
    await fsp.symlink(path.join(root, 'dir'), path.join(root, 'link'));
    expect(await getSize(path.join(root, 'file'))).toBe(1234);
    expect(await getSize(path.join(root, 'link'))).toBe(0);
    expect(await getSize(path.join(root, 'missing'))).toBe(0);
    expect(await getSize(path.join(root, 'dir'))).toBeGreaterThanOrEqual(300 * 1024);
  });

  it('handles a path with quotes, dollar signs and backticks without running anything', async () => {
    const odd = path.join(root, 'a"b$HOME`id`');
    await fsp.mkdir(odd);
    await fsp.writeFile(path.join(odd, 'f'), Buffer.alloc(8 * 1024));
    expect(await getSize(odd)).toBeGreaterThanOrEqual(8 * 1024);
  });
});

describe('safeRemove', () => {
  it('removes a folder and ignores a missing path', async () => {
    const dir = path.join(root, 'gone');
    await fsp.mkdir(dir);
    await fsp.writeFile(path.join(dir, 'f'), 'x');
    await safeRemove(dir);
    expect(await pathExists(dir)).toBe(false);
    await expect(safeRemove(path.join(root, 'never-existed'))).resolves.toBeUndefined();
  });

  it('refuses a protected path before touching anything', async () => {
    await expect(safeRemove(os.homedir())).rejects.toThrow(/Refusing to delete/);
    await expect(safeRemove('/')).rejects.toThrow(/Refusing to delete/);
  });
});

describe('resolveDeletionTarget', () => {
  let realRoot: string;
  let realpath: typeof fsp.realpath;

  beforeEach(async () => {
    realRoot = await fsp.realpath(root);
    realpath = fsp.realpath.bind(fsp);
  });

  const onRealpathOf = (leaf: string, before: () => void) =>
    vi.spyOn(fsp, 'realpath').mockImplementation(async (p, options) => {
      if (String(p) === leaf) before();
      return realpath(p, options);
    });

  it('checks and returns the real path of a leaf spelled another way, on any volume', async () => {
    await fsp.writeFile(path.join(root, 'Folder'), 'x');
    await fsp.link(path.join(root, 'Folder'), path.join(root, 'Other'));
    vi.spyOn(fsp, 'realpath').mockImplementation(async (p, options) =>
      String(p) === path.join(realRoot, 'Folder')
        ? path.join(realRoot, 'Other')
        : realpath(p, options),
    );
    expect(await resolveDeletionTarget(path.join(root, 'Folder'))).toBe(
      path.join(realRoot, 'Other'),
    );
  });

  it('checks the path as given when its parent does not resolve', async () => {
    vi.spyOn(fsp, 'realpath').mockRejectedValue(new Error('ENOENT'));
    await expect(resolveDeletionTarget('/usr/bin')).rejects.toThrow(/protected/);
  });

  it('returns a path whose parent is missing as spelled', async () => {
    const target = path.join(root, 'missing', 'x');
    expect(await resolveDeletionTarget(target)).toBe(target);
  });

  it('treats a leaf that vanishes before it is resolved as already gone', async () => {
    const leaf = path.join(realRoot, 'gone');
    onRealpathOf(leaf, () => fs.rmSync(leaf, { recursive: true }));
    await fsp.mkdir(leaf);
    await expect(safeRemove(path.join(root, 'gone'))).resolves.toBeUndefined();
    await fsp.mkdir(leaf);
    expect((await clearDir(root)).errors).toEqual([]);
  });

  it('refuses a leaf swapped for a symlink before it is resolved and leaves the target alone', async () => {
    const decoy = path.join(realRoot, 'decoy');
    await fsp.mkdir(decoy);
    await fsp.writeFile(path.join(decoy, 'keep'), 'x');
    const dir = path.join(realRoot, 'dir');
    const leaf = path.join(dir, 'victim');
    onRealpathOf(leaf, () => {
      fs.rmSync(leaf, { recursive: true });
      fs.symlinkSync(decoy, leaf);
    });
    await fsp.mkdir(leaf, { recursive: true });
    await expect(safeRemove(path.join(root, 'dir', 'victim'))).rejects.toThrow(/changed/);
    expect(await pathExists(path.join(decoy, 'keep'))).toBe(true);
    await fsp.rm(leaf);
    await fsp.mkdir(leaf);
    const { errors } = await clearDir(path.join(root, 'dir'));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('changed');
    expect(await pathExists(path.join(decoy, 'keep'))).toBe(true);
  });

  it('refuses a leaf whose real path has the same inode number on another device', async () => {
    const leaf = path.join(realRoot, 'f');
    await fsp.writeFile(leaf, 'x');
    const lstat = fsp.lstat.bind(fsp);
    let calls = 0;
    vi.spyOn(fsp, 'lstat').mockImplementation(async (p, options) => {
      const st = await lstat(p, options as { bigint: true });
      if (String(p) === leaf && ++calls === 2) st.dev += 1n;
      return st;
    });
    await expect(resolveDeletionTarget(leaf)).rejects.toThrow(/changed/);
    expect(await pathExists(leaf)).toBe(true);
  });
});

// The default macOS volume folds case and Unicode spellings; a case-sensitive volume (Linux CI, or a
// case-sensitive APFS) does not, so these run only where the temp dir answers to an upper-cased spelling.
const tmpFoldsCase = fs.existsSync(os.tmpdir().toUpperCase());

describe.skipIf(!tmpFoldsCase)('a leaf spelled another way on the default volume', () => {
  it('is checked and removed under the spelling the kernel resolves it to', async () => {
    await fsp.mkdir(path.join(root, 'Folder'));
    const real = await fsp.realpath(root);
    expect(await resolveDeletionTarget(path.join(root, 'FOLDER'))).toBe(path.join(real, 'Folder'));
  });

  it('cannot reach a protected folder through a capital sharp s', async () => {
    const home = path.join(root, 'home');
    await fsp.mkdir(path.join(home, '.ssh'), { recursive: true });
    await fsp.writeFile(path.join(home, '.ssh', 'id_decoy'), 'x');
    try {
      vi.resetModules();
      vi.stubEnv('HOME', home);
      vi.spyOn(os, 'userInfo').mockReturnValue({ homedir: home } as os.UserInfo<string>);
      const fresh = await import('./fs.js');
      await expect(fresh.safeRemove(path.join(home, '.ẞh'))).rejects.toThrow(/protected/);
      expect(await pathExists(path.join(home, '.ssh', 'id_decoy'))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

describe('sizeExcluding', () => {
  it('adds up the children except the ones to keep', async () => {
    await fsp.writeFile(path.join(root, 'a'), Buffer.alloc(100));
    await fsp.writeFile(path.join(root, 'b'), Buffer.alloc(200));
    await fsp.writeFile(path.join(root, 'c'), Buffer.alloc(400));
    expect(await sizeExcluding(root, ['c'])).toBe(300);
    expect(await sizeExcluding(root, [])).toBe(700);
  });
});

describe('a folder of ours without the owner write bit', () => {
  async function readOnlyBundle(parent: string): Promise<string> {
    const contents = path.join(parent, 'App.app', 'Contents');
    await fsp.mkdir(contents, { recursive: true });
    await fsp.writeFile(path.join(contents, 'Info.plist'), 'x');
    await fsp.mkdir(path.join(contents, 'Locked'));
    await fsp.chmod(path.join(contents, 'Locked'), 0o000);
    await fsp.chmod(contents, 0o555);
    await fsp.chmod(path.join(parent, 'App.app'), 0o555);
    return contents;
  }

  it('is removed whole by safeRemove', async () => {
    const cache = path.join(root, 'cache');
    await readOnlyBundle(cache);
    await safeRemove(cache);
    expect(await pathExists(cache)).toBe(false);
  });

  it('is removed whole by clearDir, which books its size', async () => {
    const cache = path.join(root, 'cache');
    await readOnlyBundle(path.join(cache, 'bc'));
    const { freed, errors, incomplete } = await clearDir(cache);
    expect(errors).toEqual([]);
    expect(incomplete).toBeUndefined();
    expect(freed).toBeGreaterThan(0);
    expect(await listDir(cache)).toEqual([]);
  });

  it('never changes the mode of a folder a symlink inside the target points to', async () => {
    const outside = path.join(root, 'outside');
    await fsp.mkdir(outside);
    await fsp.writeFile(path.join(outside, 'keep'), 'x');
    await fsp.chmod(outside, 0o555);
    const cache = path.join(root, 'cache');
    await readOnlyBundle(cache);
    await fsp.chmod(path.join(cache, 'App.app'), 0o755);
    await fsp.symlink(outside, path.join(cache, 'App.app', 'link'));
    await fsp.chmod(path.join(cache, 'App.app'), 0o555);
    try {
      await safeRemove(cache);
      expect(await pathExists(cache)).toBe(false);
      expect((await fsp.stat(outside)).mode & 0o777).toBe(0o555);
      expect(await listDir(outside)).toEqual(['keep']);
    } finally {
      await fsp.chmod(outside, 0o755);
    }
  });
});

// Root ignores the mode bits, so none of these removals can fail there and the guards cannot be seen.
describe.skipIf(process.getuid?.() === 0)(
  'the owner-bit retry only does what it is meant to',
  () => {
    const realChmod = fsp.chmod;
    const realReaddir = fsp.readdir;
    let base: string;

    beforeEach(async () => {
      base = await fsp.realpath(root);
    });

    async function folder(dir: string, mode: number): Promise<string> {
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(path.join(dir, 'f'), 'x');
      await fsp.chmod(dir, mode);
      return dir;
    }

    const modeOf = async (p: string) => (await fsp.lstat(p)).mode & 0o7777;

    function refuseChmodOn(...refused: string[]) {
      return vi.spyOn(fsp, 'chmod').mockImplementation(async (target, mode) => {
        if (!refused.includes(String(target))) return realChmod(target, mode);
        throw Object.assign(new Error(`EPERM: operation not permitted, chmod '${target}'`), {
          code: 'EPERM',
        });
      });
    }

    const rejectedWith = (code: string, message: string) =>
      Object.assign(new Error(`${code}: ${message}`), { code });

    it('adds exactly the owner bits and nothing else', async () => {
      const top = await folder(path.join(base, 'top'), 0o555);
      const chmod = vi.spyOn(fsp, 'chmod');
      await safeRemove(top);
      expect(chmod.mock.calls).toEqual([[top, 0o755]]);
    });

    it('keeps the group and other bits of a folder it widens when the remove still fails', async () => {
      const top = path.join(base, 'top');
      const mid = path.join(top, 'mid');
      const stuck = await folder(path.join(mid, 'stuck'), 0o555);
      await fsp.chmod(mid, 0o550);
      await fsp.chmod(top, 0o555);
      refuseChmodOn(stuck);
      await expect(safeRemove(top)).rejects.toThrow(IncompleteRemovalError);
      expect(await modeOf(mid)).toBe(0o750);
      expect(await modeOf(top)).toBe(0o755);
      expect(await modeOf(stuck)).toBe(0o555);
    });

    it('leaves a folder that belongs to another uid as it is and names the remove failure', async () => {
      const cache = path.join(base, 'cache');
      const app = await folder(path.join(cache, 'App'), 0o555);
      const realUid = process.getuid?.() ?? 0;
      vi.spyOn(process, 'getuid').mockReturnValue(realUid + 1);
      const chmod = vi.spyOn(fsp, 'chmod');
      const error = await safeRemove(cache).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(IncompleteRemovalError);
      expect((error as Error).message).toMatch(/EACCES/);
      expect(chmod).not.toHaveBeenCalled();
      expect(await modeOf(app)).toBe(0o555);
      expect(await pathExists(path.join(app, 'f'))).toBe(true);
    });

    it('never changes the mode of the target parent, a sibling, or anything outside the target', async () => {
      const parent = path.join(base, 'parent');
      const target = await folder(path.join(parent, 'target'), 0o555);
      const sibling = await folder(path.join(parent, 'sibling'), 0o555);
      await fsp.chmod(parent, 0o555);
      const chmod = vi.spyOn(fsp, 'chmod');
      await expect(safeRemove(target)).rejects.toThrow(IncompleteRemovalError);
      expect(chmod.mock.calls.length).toBeGreaterThan(0);
      for (const [changed] of chmod.mock.calls) {
        expect(path.relative(target, String(changed)).startsWith('..')).toBe(false);
      }
      expect(await modeOf(parent)).toBe(0o555);
      expect(await modeOf(sibling)).toBe(0o555);
    });

    it('does not go into a folder whose mode it could not change, and reports the remove failure', async () => {
      const top = path.join(base, 'top');
      const stuck = path.join(top, 'stuck');
      const child = await folder(path.join(stuck, 'child'), 0o555);
      await fsp.chmod(stuck, 0o555);
      refuseChmodOn(stuck);
      const error = await safeRemove(top).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(IncompleteRemovalError);
      expect((error as Error).message).toMatch(/EACCES: permission denied/);
      expect((error as Error).message).not.toMatch(/chmod/);
      expect(await modeOf(child)).toBe(0o555);
      expect(await pathExists(path.join(child, 'f'))).toBe(true);
    });

    it('retries after EPERM as well', async () => {
      const top = await folder(path.join(base, 'top'), 0o555);
      vi.spyOn(fsp, 'rm').mockRejectedValueOnce(rejectedWith('EPERM', 'operation not permitted'));
      await safeRemove(top);
      expect(await pathExists(top)).toBe(false);
    });

    it('does not retry an error that is neither EACCES nor EPERM', async () => {
      const top = await folder(path.join(base, 'top'), 0o555);
      const chmod = vi.spyOn(fsp, 'chmod');
      const rm = vi.spyOn(fsp, 'rm').mockRejectedValueOnce(rejectedWith('EBUSY', 'resource busy'));
      await expect(safeRemove(top)).rejects.toThrow(/EBUSY/);
      expect(rm).toHaveBeenCalledTimes(1);
      expect(chmod).not.toHaveBeenCalled();
      expect(await modeOf(top)).toBe(0o555);
    });

    it('reports the error of the second remove, not the first', async () => {
      const top = await folder(path.join(base, 'top'), 0o555);
      vi.spyOn(fsp, 'rm')
        .mockRejectedValueOnce(rejectedWith('EACCES', 'first failure'))
        .mockRejectedValueOnce(rejectedWith('EACCES', 'second failure'));
      const error = await safeRemove(top).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(IncompleteRemovalError);
      expect((error as Error).message).toContain('second failure');
      expect((error as Error).message).not.toContain('first failure');
    });

    it('does not let a folder it cannot read stop the second remove from being the error', async () => {
      const top = path.join(base, 'top');
      await folder(path.join(top, 'sub'), 0o555);
      vi.spyOn(fsp, 'readdir').mockImplementation((async (dir: string, ...rest: unknown[]) => {
        if (dir === top)
          throw rejectedWith('ENOENT', `no such file or directory, scandir '${dir}'`);
        return (realReaddir as (...a: unknown[]) => Promise<string[]>)(dir, ...rest);
      }) as never);
      const error = await safeRemove(top).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(IncompleteRemovalError);
      expect((error as Error).message).toMatch(/EACCES/);
      expect((error as Error).message).not.toMatch(/ENOENT|scandir/);
    });

    it('keeps giving bits back to the folders after one that vanished', async () => {
      const top = path.join(base, 'top');
      await folder(path.join(top, 'locked'), 0o555);
      vi.spyOn(fsp, 'readdir').mockImplementation((async (dir: string, ...rest: unknown[]) => {
        const names = await (realReaddir as (...a: unknown[]) => Promise<string[]>)(dir, ...rest);
        return dir === top ? ['gone', ...names] : names;
      }) as never);
      await safeRemove(top);
      expect(await pathExists(top)).toBe(false);
    });

    describe('when macOS App Management could be the reason', () => {
      let refused: string[];

      beforeEach(() => {
        flushWarnings();
        refused = [];
      });

      // refuseChmodOn replaces the list of the spy before it, so every bundle's paths go in together
      async function stuckBundle(parent: string): Promise<string> {
        const bundle = path.join(parent, 'Stuck.app');
        const contents = await folder(path.join(bundle, 'Contents'), 0o555);
        await fsp.chmod(bundle, 0o555);
        refused.push(contents, bundle);
        refuseChmodOn(...refused);
        return bundle;
      }

      it('points to App Management when the owner-bit retry fails inside an .app bundle', async () => {
        const cache = path.join(base, 'cache');
        const bundle = await stuckBundle(path.join(cache, 'bc'));
        await expect(safeRemove(cache)).rejects.toThrow(IncompleteRemovalError);
        const [message] = flushWarnings();
        expect(message).toContain('App Management');
        expect(message).toContain('Privacy & Security');
        expect(message?.split('\n')[1]).toBe(`    ${bundle}`);
        expect(message).not.toContain('Contents');
      });

      it('gives one warning that names every stuck bundle clearDir meets', async () => {
        const cache = path.join(base, 'cache');
        const first = await stuckBundle(path.join(cache, 'one'));
        const second = await stuckBundle(path.join(cache, 'two'));
        const { errors } = await clearDir(cache);
        expect(errors).toHaveLength(2);
        const messages = flushWarnings();
        expect(messages).toHaveLength(1);
        expect(messages[0]).toContain(first);
        expect(messages[0]).toContain(second);
      });

      it('points to it when the target is the .app bundle itself', async () => {
        const bundle = await stuckBundle(path.join(base, 'apps'));
        await expect(safeRemove(bundle)).rejects.toThrow(IncompleteRemovalError);
        expect(flushWarnings()[0]).toContain('App Management');
      });

      it('points to it when a file inside an .app bundle cannot be removed', async () => {
        const file = path.join(base, 'Plain.app', 'Contents', 'Info.plist');
        await fsp.mkdir(path.dirname(file), { recursive: true });
        await fsp.writeFile(file, 'x');
        vi.spyOn(fsp, 'rm').mockRejectedValue(
          Object.assign(new Error(`EPERM: operation not permitted, unlink '${file}'`), {
            code: 'EPERM',
            path: file,
          }),
        );
        await expect(safeRemove(file)).rejects.toThrow(/EPERM/);
        expect(flushWarnings()[0]).toContain(path.join(base, 'Plain.app'));
      });

      it('stays quiet for a folder outside any .app bundle', async () => {
        const top = await folder(path.join(base, 'plain', 'top'), 0o555);
        refuseChmodOn(top);
        await expect(safeRemove(top)).rejects.toThrow(IncompleteRemovalError);
        expect(flushWarnings()).toEqual([]);
      });

      it('stays quiet for a name that only looks like .app', async () => {
        const top = await folder(path.join(base, 'my.application', 'top'), 0o555);
        refuseChmodOn(top);
        await expect(safeRemove(top)).rejects.toThrow(IncompleteRemovalError);
        expect(flushWarnings()).toEqual([]);
      });

      it('stays quiet when the failure is not a permission error', async () => {
        const bundle = await folder(path.join(base, 'Busy.app'), 0o555);
        vi.spyOn(fsp, 'rm').mockRejectedValue(
          Object.assign(new Error(`EBUSY: resource busy, rmdir '${bundle}'`), {
            code: 'EBUSY',
            path: bundle,
          }),
        );
        await expect(safeRemove(bundle)).rejects.toThrow(/EBUSY/);
        expect(flushWarnings()).toEqual([]);
      });

      it.each(['EBUSY', 'ENOENT'])(
        'stays quiet when a file inside an .app bundle fails with %s',
        async (code) => {
          const file = path.join(base, 'Busy.app', 'Contents', 'Info.plist');
          await fsp.mkdir(path.dirname(file), { recursive: true });
          await fsp.writeFile(file, 'x');
          vi.spyOn(fsp, 'rm').mockRejectedValue(
            Object.assign(new Error(`${code}: failed, unlink '${file}'`), {
              code,
              path: file,
            }),
          );
          await expect(safeRemove(file)).rejects.toThrow(code);
          expect(flushWarnings()).toEqual([]);
        },
      );

      it('stays quiet when the second remove inside an .app bundle fails for another reason', async () => {
        const bundle = await folder(path.join(base, 'Busy.app', 'Contents'), 0o555);
        vi.spyOn(fsp, 'rm')
          .mockRejectedValueOnce(rejectedWith('EACCES', 'first failure'))
          .mockRejectedValueOnce(rejectedWith('EBUSY', 'resource busy'));
        await expect(safeRemove(path.dirname(bundle))).rejects.toThrow(IncompleteRemovalError);
        expect(flushWarnings()).toEqual([]);
      });

      it('names the target when the refusal does not name a path', async () => {
        const bundle = await folder(path.join(base, 'Nameless.app', 'Contents'), 0o555);
        const target = path.dirname(bundle);
        vi.spyOn(fsp, 'rm').mockRejectedValue(rejectedWith('EACCES', 'permission denied'));
        await expect(safeRemove(target)).rejects.toThrow(IncompleteRemovalError);
        expect(flushWarnings()[0]).toContain(target);
      });

      it('stays quiet when the remove works after the retry', async () => {
        const bundle = await folder(path.join(base, 'Fine.app', 'Contents'), 0o555);
        await safeRemove(path.dirname(bundle));
        expect(flushWarnings()).toEqual([]);
      });
    });
  },
);
describe('canWriteFile', () => {
  const file = () => path.join(root, 'f.log');

  it.skipIf(process.getuid?.() === 0)(
    'needs both read and write permission on the file',
    async () => {
      await fsp.writeFile(file(), 'x');
      const allowed: boolean[] = [];
      for (const mode of [0o600, 0o400, 0o200]) {
        await fsp.chmod(file(), mode);
        allowed.push(await canWriteFile(file()));
      }
      expect(allowed).toEqual([true, false, false]);
    },
  );

  it('is false for a file that is not there', async () => {
    expect(await canWriteFile(file())).toBe(false);
  });
});
