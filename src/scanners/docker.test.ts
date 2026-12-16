import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../utils/exec.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/exec.js')>()),
  commandExists: vi.fn(),
  run: vi.fn(),
}));

import type { ScannerReport } from '../types.js';
import { commandExists, run } from '../utils/exec.js';
import { autoSelect } from '../utils/selection.js';
import { DockerScanner, prunedBytes, reclaimableBytes, unusedAnonymousVolumes } from './docker.js';

const DF = `TYPE            TOTAL     ACTIVE    SIZE      RECLAIMABLE
Images          10        2         5GB       3GB (60%)
Containers      3         1         100MB     50MB (50%)
Local Volumes   4         1         20GB      15GB (75%)
Build Cache     50        0         2GB       1GB (50%)
`;

beforeEach(() => {
  vi.mocked(run).mockReset();
});

// Real `docker system df` output from Docker Desktop: the build cache row has no percentage.
const REAL_DF = `TYPE            TOTAL     ACTIVE    SIZE      RECLAIMABLE
Images          1         1         298MB     0B (0%)
Containers      1         1         0B        0B
Local Volumes   2         2         0B        0B
Build Cache     162       0         7.864GB   7.864GB
`;

describe('reclaimableBytes', () => {
  it('counts a row whose reclaimable size has no percentage, like the real build cache row', () => {
    expect(reclaimableBytes(REAL_DF)).toBe(7.864e9);
  });

  it('reads the reclaimable column of the tab format used by the scan', () => {
    const tabs = 'Images\t5GB\t3GB (60%)\nBuild Cache\t2GB\t1GB\nLocal Volumes\t20GB\t15GB (75%)';
    expect(reclaimableBytes(tabs)).toBe(4e9);
  });

  it('reads sizes in the decimal units docker prints, kB included', () => {
    expect(reclaimableBytes('Images\t5GB\t1.5GB (30%)\nContainers\t9kB\t632.1kB')).toBe(
      1.5e9 + 632_100,
    );
  });

  it('is zero when nothing is reclaimable', () => {
    expect(reclaimableBytes('Images\t298MB\t0B (0%)\nContainers\t0B\t0B')).toBe(0);
  });

  it('leaves volumes out, since the prune never touches them', () => {
    expect(reclaimableBytes(DF)).toBe(4e9 + 50e6);
  });
});

describe('prunedBytes', () => {
  it('reads the decimal size docker prints, kB included, rounded to a byte', () => {
    expect(prunedBytes('Total reclaimed space: 632.1kB\n')).toBe(632_100);
    expect(prunedBytes('Total reclaimed space: 1.2345kB')).toBe(1235);
    expect(prunedBytes('Total reclaimed space: 2.5GB')).toBe(2.5e9);
  });

  it('takes the last total when docker prints more than one', () => {
    expect(prunedBytes('Total reclaimed space: 1GB\nTotal reclaimed space: 3GB\n')).toBe(3e9);
  });

  it('reads only a line that starts with the total, never an image name that holds it', () => {
    expect(prunedBytes('deleted: my-Total reclaimed space: 9GB\n')).toBe(0);
  });
});

describe('DockerScanner.scan', () => {
  it('asks docker for its numbers once and reports the reclaimable total', async () => {
    vi.mocked(commandExists).mockResolvedValue(true);
    const runMock = vi.mocked(run);
    runMock.mockReset();
    runMock.mockResolvedValue({
      stdout:
        'Images\t298MB\t0B (0%)\nBuild Cache\t7.864GB\t7.864GB\nLocal Volumes\t5GB\t5GB (100%)\n',
      stderr: '',
      code: 0,
    });

    const results = await new DockerScanner().scan();

    const dfCalls = runMock.mock.calls.filter(([command]) =>
      command.startsWith('docker system df --format'),
    );
    expect(dfCalls).toHaveLength(1);
    const system = results.find((r) => r.path === 'docker:system');
    expect(system?.size).toBe(7.864e9);
    expect(system?.irreversible).toBe(true);
  });
});

describe('DockerScanner.clean', () => {
  it('prunes images, containers and build cache but never volumes', async () => {
    const runMock = vi.mocked(run);
    runMock.mockResolvedValue({ stdout: '', stderr: '', code: 0 });
    await new DockerScanner().clean([
      {
        path: 'docker:system',
        size: 1,
        label: 'Docker',
        category: 'docker',
        risk: 'risky',
      },
    ]);
    const commands = runMock.mock.calls.map(([command]) => command);
    expect(commands).toEqual(['docker system prune -a -f']);
  });
});

const ANON = 'com.docker.volume.anonymous=';

// Shape of `docker system df -v --format json` from Docker 29.
const DF_JSON = JSON.stringify({
  Volumes: [
    { Name: 'a1b2', Links: '0', Size: '713.7MB', Labels: ANON },
    { Name: 'used', Links: '1', Size: '2GB', Labels: ANON },
    { Name: 'empty', Links: '0', Size: '0B', Labels: ANON },
    {
      Name: 'nav-student-service_postgres_data',
      Links: '0',
      Size: '48.49MB',
      Labels:
        'com.docker.compose.project=nav-student-service,com.docker.compose.volume=postgres_data',
    },
    { Name: 'pw197-nm-root', Links: '0', Size: '1.157GB', Labels: '' },
  ],
});

const vol = (over: Record<string, unknown>) => ({
  Name: 'v1',
  Links: '0',
  Size: '1MB',
  Labels: ANON,
  ...over,
});
const df = (...volumes: unknown[]) => JSON.stringify({ Volumes: volumes });
const offered = (...volumes: unknown[]) => unusedAnonymousVolumes(df(...volumes)).length;

describe('unusedAnonymousVolumes', () => {
  it('keeps only unused anonymous volumes with a size, never a named one', () => {
    expect(unusedAnonymousVolumes(DF_JSON)).toEqual([{ name: 'a1b2', size: 713.7e6 }]);
  });

  it('is empty for output it cannot read', () => {
    expect(unusedAnonymousVolumes('Images\t1GB\t0B')).toEqual([]);
  });

  it('takes a link count of exactly 0, as a number or a string, and nothing else', () => {
    const links = [0, '0', -1, '-1', 'N/A', 1, '1', '', null, ' ', false, [], undefined];
    expect(links.map((l) => offered(vol({ Links: l })))).toEqual([
      1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ]);
  });

  it('takes the anonymous label only when it is the whole label text', () => {
    const labels = [
      ANON,
      `a=b,${ANON}`,
      `${ANON},c=d`,
      `x,${ANON}`,
      'my.anonymous=1',
      `${ANON}x`,
      '',
      undefined,
      null,
      { 'com.docker.volume.anonymous': '' },
    ];
    expect(labels.map((l) => offered(vol({ Labels: l })))).toEqual([1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('reads the units docker prints, kB and KB included, and skips a size it cannot read', () => {
    const size = (s: unknown) => unusedAnonymousVolumes(df(vol({ Size: s }))).map((v) => v.size);
    expect([size('512kB'), size('512KB'), size('1.5GB')]).toEqual([
      [512_000],
      [512_000],
      [1_500_000_000],
    ]);
    expect(
      ['N/A', undefined, 12, '0B', '~1MB', '1MB!', '1MB (shared)'].map((s) => size(s)),
    ).toEqual([[], [], [], [], [], [], []]);
  });

  it('skips a volume with no usable name', () => {
    expect(offered(vol({ Name: '' }), vol({ Name: undefined }), vol({ Name: 7 }))).toBe(0);
  });

  it('gives nothing, and never throws, for a shape that is not a list of volume objects', () => {
    const shapes = [
      '{"Volumes":{"a":{"Name":"x"}}}',
      '{"Volumes":"x"}',
      '{"Volumes":null}',
      '{"Volumes":[null,1,"x",[]]}',
      '{}',
      '[]',
      'null',
      '7',
      '"x"',
    ];
    for (const shape of shapes) expect(unusedAnonymousVolumes(shape)).toEqual([]);
  });

  it('still reads the good volumes around a malformed entry', () => {
    expect(unusedAnonymousVolumes(df(null, vol({ Name: 'ok' }), 'x')).map((v) => v.name)).toEqual([
      'ok',
    ]);
  });
});

describe('DockerScanner anonymous volumes', () => {
  async function scanVolumes(json: string, dfCode = 0) {
    vi.mocked(commandExists).mockResolvedValue(true);
    vi.mocked(run).mockImplementation(async (command) => {
      if (command.startsWith('docker system df -v')) return { stdout: json, stderr: '', code: 0 };
      return { stdout: 'Images\t5GB\t3GB (60%)', stderr: '', code: dfCode };
    });
    return new DockerScanner().scan();
  }

  const volumeItems = (results: Awaited<ReturnType<typeof scanVolumes>>) =>
    results.filter((r) => r.path.startsWith('docker:volume:'));

  it('offers each unused anonymous volume as its own item, never a named or used one', async () => {
    const json = df(
      vol({ Name: 'aaaa', Size: '1GB' }),
      vol({ Name: 'bbbb', Size: '2GB' }),
      vol({ Name: 'named', Size: '3GB', Labels: '' }),
    );
    const items = volumeItems(await scanVolumes(json));
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      path: 'docker:volume:aaaa',
      size: 1e9,
      risk: 'risky',
      irreversible: true,
      byHand: true,
      atMost: true,
    });
    expect(items[1]).toMatchObject({
      path: 'docker:volume:bbbb',
      size: 2e9,
      risk: 'risky',
      irreversible: true,
      byHand: true,
      atMost: true,
    });
  });

  it('never lets --yes take a volume, not even with --category docker, while the prune is taken', async () => {
    const results = await scanVolumes(df(vol({ Name: 'aaaa' })));
    const report: ScannerReport = {
      name: 'Docker',
      category: 'docker',
      description: '',
      risk: 'risky',
      results,
      totalSize: 0,
    };
    const picked = (all: boolean, explicit: boolean) =>
      autoSelect([report], all, explicit)
        .map((r) => r.path)
        .filter((p) => p.startsWith('docker:'));
    expect(picked(true, true)).toEqual(['docker:system']);
    expect(picked(true, false)).toEqual([]);
  });

  it('asks docker for the volume list once, as json, and only when the summary call worked', async () => {
    await scanVolumes(df(vol({})));
    const asked = () =>
      vi.mocked(run).mock.calls.filter(([c]) => c === 'docker system df -v --format json');
    expect(asked()).toHaveLength(1);
    vi.mocked(run).mockClear();
    const results = await scanVolumes(df(vol({})), 1);
    expect(asked()).toHaveLength(0);
    expect(volumeItems(results)).toEqual([]);
  });

  it('still offers the prune when the volume list is malformed', async () => {
    const results = await scanVolumes('{"Volumes":{"a":1}}');
    expect(results.map((r) => r.path).filter((p) => p.startsWith('docker:'))).toEqual([
      'docker:system',
    ]);
  });

  it('removes exactly the picked volume and nothing on a dry run', async () => {
    const runMock = vi.mocked(run);
    runMock.mockResolvedValue({ stdout: '', stderr: '', code: 0 });
    const item = {
      path: 'docker:volume:a1b2',
      size: 5,
      label: 'v',
      category: 'docker',
      risk: 'risky' as const,
    };
    expect((await new DockerScanner().clean([item], true)).freed).toBe(5);
    expect(runMock).not.toHaveBeenCalled();
    const { freed } = await new DockerScanner().clean([item]);
    expect(freed).toBe(5);
    expect(runMock.mock.calls.map(([c]) => c)).toEqual(["docker volume rm 'a1b2'"]);
  });

  it('removes each picked volume once and no other', async () => {
    vi.mocked(run).mockResolvedValue({ stdout: '', stderr: '', code: 0 });
    const pick = (name: string) => ({
      path: `docker:volume:${name}`,
      size: 1,
      label: 'v',
      category: 'docker',
      risk: 'risky' as const,
    });
    await new DockerScanner().clean([pick('aaaa'), pick('bbbb')]);
    expect(vi.mocked(run).mock.calls.map(([c]) => c)).toEqual([
      "docker volume rm 'aaaa'",
      "docker volume rm 'bbbb'",
    ]);
  });

  it('books nothing when docker refuses the removal, as for a volume back in use', async () => {
    vi.mocked(run).mockResolvedValue({ stdout: '', stderr: 'volume is in use', code: 1 });
    const { freed, errors } = await new DockerScanner().clean([
      { path: 'docker:volume:a1b2', size: 5, label: 'v', category: 'docker', risk: 'risky' },
    ]);
    expect(freed).toBe(0);
    expect(errors.join()).toContain('volume is in use');
  });
});
