import fsp from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ home: '', sizes: new Map<string, number>() }));

vi.mock('../utils/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/paths.js')>();
  const os = await import('node:os');
  const fs = await import('node:fs');
  const nodePath = await import('node:path');
  h.home = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'mdc-exechome-'));
  return { ...actual, HOME: h.home };
});
vi.mock('../utils/fs.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/fs.js')>();
  return { ...actual, getSize: async (p: string) => h.sizes.get(p) ?? 0 };
});
vi.mock('../utils/exec.js', () => ({
  asInvokingUser: vi.fn((command: string) => command),
  commandExists: vi.fn(),
  run: vi.fn(),
}));

import type { ScanResult } from '../types.js';
import { asInvokingUser, commandExists, run } from '../utils/exec.js';
import { DockerScanner } from './docker.js';
import { HomebrewScanner } from './homebrew.js';
import { IosSimulatorsScanner } from './ios-simulators.js';

const runMock = vi.mocked(run);
const existsMock = vi.mocked(commandExists);
const ok = (stdout = '') => ({ stdout, stderr: '', code: 0 });
const fail = (stderr = 'boom') => ({ stdout: '', stderr, code: 1 });
const commands = () => runMock.mock.calls.map(([command]) => command);
const MB = 1024 * 1024;

const item = (p: string, size = 5 * MB): ScanResult => ({
  path: p,
  size,
  label: p,
  category: 'x',
  risk: 'safe',
});

async function put(rel: string, size: number): Promise<string> {
  const dir = path.join(h.home, rel);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'file'), 'x');
  h.sizes.set(dir, size);
  return dir;
}

/** Every command answers `answer`; `command` also leaves `dir` at `after` bytes, as a real cleanup would. */
function shrinkOn(command: string, dir: string, after: number, answer = ok()): void {
  runMock.mockImplementation(async (c: string) => {
    if (c === command) h.sizes.set(dir, after);
    return c === command ? ok() : answer;
  });
}

beforeEach(async () => {
  runMock.mockReset();
  existsMock.mockReset();
  h.sizes.clear();
  for (const name of await fsp.readdir(h.home)) {
    await fsp.rm(path.join(h.home, name), { recursive: true, force: true });
  }
});

afterAll(async () => {
  await fsp.rm(h.home, { recursive: true, force: true });
});

describe('HomebrewScanner', () => {
  it('reports nothing when brew is missing, fails or prints no cache path', async () => {
    runMock.mockResolvedValueOnce(fail());
    expect(await new HomebrewScanner().scan()).toEqual([]);
    runMock.mockResolvedValueOnce(ok()).mockResolvedValueOnce(fail());
    expect(await new HomebrewScanner().scan()).toEqual([]);
    runMock.mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok('  \n'));
    expect(await new HomebrewScanner().scan()).toEqual([]);
  });

  it('reports the cache folder as one cleanup item with its size', async () => {
    const cache = await put('brew-cache', 12 * MB);
    runMock.mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok(`${cache}\n`));
    const [result, ...rest] = await new HomebrewScanner().scan();
    expect(rest).toEqual([]);
    expect(result).toMatchObject({ path: 'brew:cleanup', size: 12 * MB, category: 'homebrew' });
    expect(result?.description).toContain(cache);
    expect(result?.description).toContain('--prune=all');
    expect(result?.description).toContain('at most');
    expect(result?.atMost).toBe(true);
  });

  it('reports nothing for a cache folder that is missing or empty', async () => {
    runMock.mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok(path.join(h.home, 'nope')));
    expect(await new HomebrewScanner().scan()).toEqual([]);
    const cache = await put('empty-cache', 0);
    runMock.mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok(cache));
    expect(await new HomebrewScanner().scan()).toEqual([]);
  });

  it('runs brew cleanup for real, books what left the cache and reports a failure', async () => {
    const cache = await put('brew-cache', 12 * MB);
    shrinkOn('brew cleanup -s --prune=all', cache, 9 * MB, ok(cache));
    const done = await new HomebrewScanner().clean([item('brew:cleanup', 12 * MB)]);
    expect(commands()).toEqual(['brew --cache', 'brew cleanup -s --prune=all']);
    expect(done).toEqual({ freed: 3 * MB, errors: [], measured: true });

    runMock.mockReset();
    runMock.mockResolvedValueOnce(ok(cache)).mockResolvedValueOnce(fail('no space'));
    const failed = await new HomebrewScanner().clean([item('brew:cleanup')]);
    expect(failed.freed).toBe(0);
    expect(failed.errors[0]).toContain('no space');
    expect(failed.errors[0]).toContain('not fully removed (some files may be gone)');
    expect(failed.incomplete).toBe(1);
  });

  it('books nothing when brew cleanup leaves the cache as big as it was', async () => {
    const cache = await put('brew-cache', 12 * MB);
    runMock.mockResolvedValueOnce(ok(`${cache}\n`)).mockResolvedValueOnce(ok());
    const { freed } = await new HomebrewScanner().clean([item('brew:cleanup', 12 * MB)]);
    expect(freed).toBe(0);
  });

  it('books nothing when the cache grew during the cleanup', async () => {
    const cache = await put('brew-cache', 12 * MB);
    shrinkOn('brew cleanup -s --prune=all', cache, 13 * MB, ok(cache));
    expect((await new HomebrewScanner().clean([item('brew:cleanup', 12 * MB)])).freed).toBe(0);
  });

  it('runs no cleanup when brew --cache fails, even with a path printed', async () => {
    const cache = await put('brew-cache', 12 * MB);
    runMock.mockResolvedValueOnce({ stdout: cache, stderr: 'warning', code: 1 });
    const { freed, errors } = await new HomebrewScanner().clean([item('brew:cleanup')]);
    expect(commands()).toEqual(['brew --cache']);
    expect(freed).toBe(0);
    expect(errors[0]).toContain('warning');
  });

  it('runs no cleanup when brew no longer names its cache', async () => {
    runMock.mockResolvedValueOnce(fail('brew broke'));
    const { freed, errors, incomplete } = await new HomebrewScanner().clean([item('brew:cleanup')]);
    expect(commands()).toEqual(['brew --cache']);
    expect(freed).toBe(0);
    expect(errors[0]).toContain('brew broke');
    expect(incomplete).toBeUndefined();
  });

  it('runs nothing on a dry run', async () => {
    const result = await new HomebrewScanner().clean([item('brew:cleanup')], true);
    expect(runMock).not.toHaveBeenCalled();
    expect(result).toEqual({ freed: 5 * MB, errors: [] });
  });
});

describe('IosSimulatorsScanner', () => {
  const devices = 'Library/Developer/CoreSimulator/Devices';

  it('offers the simulator cleanup only when xcrun exists', async () => {
    await put(devices, 9 * MB);
    runMock.mockResolvedValue(ok('/usr/bin/simctl'));
    existsMock.mockResolvedValue(false);
    expect(await new IosSimulatorsScanner().scan()).toEqual([]);
    existsMock.mockResolvedValue(true);
    const [result] = await new IosSimulatorsScanner().scan();
    expect(result).toMatchObject({
      path: 'xcrun:simctl:unavailable',
      size: 9 * MB,
      atMost: true,
    });
    expect(result?.description).toContain('at most');
  });

  it('offers the simulator cleanup only when xcrun can find simctl, which Command Line Tools lack', async () => {
    await put(devices, 9 * MB);
    await put('Library/Developer/Xcode/DerivedData', 3 * MB);
    existsMock.mockResolvedValue(true);
    runMock.mockImplementation(async (command) =>
      command === 'xcode-select -p'
        ? ok('/Library/Developer/CommandLineTools')
        : fail('xcrun: error: unable to find utility "simctl"'),
    );
    expect((await new IosSimulatorsScanner().scan()).map((r) => path.basename(r.path))).toEqual([
      'DerivedData',
    ]);
    expect(commands()).toEqual(['xcode-select -p', 'xcrun --find simctl']);
    expect(asInvokingUser).toHaveBeenCalledWith('xcrun --find simctl');
    runMock.mockReset();
    runMock.mockResolvedValue(ok('/usr/bin/simctl'));
    expect((await new IosSimulatorsScanner().scan()).map((r) => path.basename(r.path))).toEqual([
      'xcrun:simctl:unavailable',
      'DerivedData',
    ]);
  });

  it('never calls xcrun without a developer folder, so a scan cannot raise the tools install dialog', async () => {
    await put(devices, 9 * MB);
    await put('Library/Developer/Xcode/DerivedData', 3 * MB);
    existsMock.mockResolvedValue(true);
    runMock.mockImplementation(async (command) =>
      command === 'xcode-select -p' ? fail('unable to get active developer directory') : ok(),
    );
    expect((await new IosSimulatorsScanner().scan()).map((r) => path.basename(r.path))).toEqual([
      'DerivedData',
    ]);
    expect(commands()).toEqual(['xcode-select -p']);
    expect(asInvokingUser).toHaveBeenCalledWith('xcode-select -p');
  });

  it('reports DerivedData as safe and Archives as moderate', async () => {
    existsMock.mockResolvedValue(false);
    await put('Library/Developer/Xcode/DerivedData', 3 * MB);
    await put('Library/Developer/Xcode/Archives', 4 * MB);
    const results = await new IosSimulatorsScanner().scan();
    expect(results.map((r) => [path.basename(r.path), r.risk])).toEqual([
      ['DerivedData', 'safe'],
      ['Archives', 'moderate'],
    ]);
  });

  it('marks only the Archives irreversible', async () => {
    existsMock.mockResolvedValue(true);
    runMock.mockResolvedValue(ok('/usr/bin/simctl'));
    await put('Library/Developer/CoreSimulator/Devices', 2 * MB);
    await put('Library/Developer/Xcode/DerivedData', 3 * MB);
    await put('Library/Developer/Xcode/Archives', 4 * MB);
    const results = await new IosSimulatorsScanner().scan();
    expect(results.map((r) => [path.basename(r.path), r.irreversible ?? false])).toEqual([
      ['xcrun:simctl:unavailable', false],
      ['DerivedData', false],
      ['Archives', true],
    ]);
  });

  it('deletes unavailable simulators through simctl and DerivedData through the guard', async () => {
    const sims = await put(devices, 9 * MB);
    const derived = await put('Library/Developer/Xcode/DerivedData', 3 * MB);
    shrinkOn('xcrun simctl delete unavailable', sims, 7 * MB);
    const { freed, errors, measured } = await new IosSimulatorsScanner().clean([
      item('xcrun:simctl:unavailable', 9 * MB),
      item(derived, 3 * MB),
    ]);
    expect(commands()).toEqual(['xcrun simctl delete unavailable']);
    expect(errors).toEqual([]);
    expect(freed).toBe(2 * MB + 3 * MB);
    expect(measured).toBe(true);
    await expect(fsp.stat(derived)).rejects.toThrow();
  });

  it('books nothing when the simulators grew during the delete', async () => {
    const sims = await put(devices, 9 * MB);
    shrinkOn('xcrun simctl delete unavailable', sims, 10 * MB);
    const { freed } = await new IosSimulatorsScanner().clean([
      item('xcrun:simctl:unavailable', 9 * MB),
    ]);
    expect(freed).toBe(0);
  });

  it('books nothing when no simulator was unavailable', async () => {
    await put(devices, 9 * MB);
    runMock.mockResolvedValue(ok());
    const { freed } = await new IosSimulatorsScanner().clean([
      item('xcrun:simctl:unavailable', 9 * MB),
    ]);
    expect(freed).toBe(0);
  });

  it('reports a simctl failure and does not count its size', async () => {
    runMock.mockResolvedValue(fail('simctl broke'));
    const { freed, errors, incomplete } = await new IosSimulatorsScanner().clean([
      item('xcrun:simctl:unavailable', 2 * MB),
    ]);
    expect(freed).toBe(0);
    expect(errors[0]).toContain('simctl broke');
    expect(incomplete).toBe(1);
  });

  it('touches nothing on a dry run', async () => {
    const derived = await put('Library/Developer/Xcode/DerivedData', 3 * MB);
    const { freed } = await new IosSimulatorsScanner().clean(
      [item('xcrun:simctl:unavailable', 2 * MB), item(derived, 3 * MB)],
      true,
    );
    expect(runMock).not.toHaveBeenCalled();
    expect(freed).toBe(5 * MB);
    await expect(fsp.stat(derived)).resolves.toBeDefined();
  });
});

describe('DockerScanner', () => {
  const DF = 'Images\t3GB (60%)\nBuild Cache\t1GB (50%)\n';

  it('reports nothing without docker', async () => {
    existsMock.mockResolvedValue(false);
    expect(await new DockerScanner().scan()).toEqual([]);
  });

  it('reports the reclaimable total as one prune item and the VM disk as info only', async () => {
    existsMock.mockResolvedValue(true);
    runMock.mockResolvedValueOnce(ok(DF)).mockResolvedValueOnce(fail());
    await put('Library/Containers/com.docker.docker/Data/vms', 20 * MB);
    const results = await new DockerScanner().scan();
    expect(results.map((r) => [r.path, r.cleanable])).toEqual([
      ['docker:system', undefined],
      [path.join(h.home, 'Library/Containers/com.docker.docker/Data/vms'), false],
    ]);
    expect(results[0]?.size).toBe(4e9);
  });

  it('reports no prune item when docker is not answering', async () => {
    existsMock.mockResolvedValue(true);
    runMock.mockResolvedValue(fail('daemon not running'));
    expect(await new DockerScanner().scan()).toEqual([]);
  });

  it('runs nothing on a dry run and refuses to clean the VM disk', async () => {
    const dry = await new DockerScanner().clean([item('docker:system', 7)], true);
    expect(runMock).not.toHaveBeenCalled();
    expect(dry).toEqual({ freed: 7, errors: [] });
    const vm = await new DockerScanner().clean([item('/some/vms', 9)]);
    expect(vm.freed).toBe(0);
    expect(vm.errors[0]).toContain('skipped');
  });

  it('books the space the prune says it reclaimed, in decimal units, not the scanned size', async () => {
    runMock.mockResolvedValueOnce(
      ok('Deleted Images:\ndeleted: sha256:ab12\n\nTotal reclaimed space: 1.5GB\n'),
    );
    const { freed, errors } = await new DockerScanner().clean([item('docker:system', 4e9)]);
    expect(commands()).toEqual(['docker system prune -a -f']);
    expect(errors).toEqual([]);
    expect(freed).toBe(1.5e9);
  });

  it('books nothing when the prune prints no reclaimed space', async () => {
    runMock.mockResolvedValueOnce(ok('Total reclaimed space: 0B\n'));
    expect((await new DockerScanner().clean([item('docker:system', 4e9)])).freed).toBe(0);
    runMock.mockResolvedValueOnce(ok(''));
    expect((await new DockerScanner().clean([item('docker:system', 4e9)])).freed).toBe(0);
  });

  it('reports a failed prune and does not count its size', async () => {
    runMock.mockResolvedValueOnce(fail('prune failed'));
    const { freed, errors, incomplete } = await new DockerScanner().clean([
      item('docker:system', 7),
    ]);
    expect(freed).toBe(0);
    expect(errors[0]).toContain('prune failed');
    expect(incomplete).toBe(1);
  });
});

describe('size floors, pinned at the byte', () => {
  it('HomebrewScanner reports a cache folder of a single byte', async () => {
    const cache = await put('brew-cache', 1);
    runMock.mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok(cache));
    expect((await new HomebrewScanner().scan()).map((r) => r.size)).toEqual([1]);
  });

  it.each([
    ['xcrun:simctl:unavailable', 'Library/Developer/CoreSimulator/Devices'],
    ['DerivedData', 'Library/Developer/Xcode/DerivedData'],
    ['Archives', 'Library/Developer/Xcode/Archives'],
  ])(
    'IosSimulatorsScanner skips an empty %s folder and reports one of a single byte',
    async (name, folder) => {
      existsMock.mockResolvedValue(true);
      runMock.mockResolvedValue(ok('/usr/bin/simctl'));
      await put(folder, 0);
      expect(await new IosSimulatorsScanner().scan()).toEqual([]);
      await put(folder, 1);
      expect(
        (await new IosSimulatorsScanner().scan()).map((r) => [path.basename(r.path), r.size]),
      ).toEqual([[name, 1]]);
    },
  );

  it('DockerScanner skips an empty VM folder and reports one of a single byte', async () => {
    existsMock.mockResolvedValue(true);
    runMock.mockResolvedValue(fail());
    const vms = await put('Library/Containers/com.docker.docker/Data/vms', 0);
    expect(await new DockerScanner().scan()).toEqual([]);
    h.sizes.set(vms, 1);
    expect((await new DockerScanner().scan()).map((r) => [r.path, r.size])).toEqual([[vms, 1]]);
  });

  it('DockerScanner offers no prune for nothing reclaimable and offers one for a single byte', async () => {
    existsMock.mockResolvedValue(true);
    runMock.mockResolvedValueOnce(ok('Images\t0B (0%)\n')).mockResolvedValueOnce(fail());
    expect(await new DockerScanner().scan()).toEqual([]);
    runMock.mockResolvedValueOnce(ok('Images\t1B (100%)\n')).mockResolvedValueOnce(fail());
    expect((await new DockerScanner().scan()).map((r) => [r.path, r.size])).toEqual([
      ['docker:system', 1],
    ]);
  });
});
