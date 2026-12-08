import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../utils/exec.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/exec.js')>()),
  commandExists: vi.fn(),
  run: vi.fn(),
}));

import { commandExists, run } from '../utils/exec.js';
import { DockerScanner, reclaimableBytes, unusedAnonymousVolumes } from './docker.js';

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
    expect(reclaimableBytes(REAL_DF)).toBe(Math.round(7.864 * 1024 ** 3));
  });

  it('reads the reclaimable column of the tab format used by the scan', () => {
    const tabs = 'Images\t5GB\t3GB (60%)\nBuild Cache\t2GB\t1GB\nLocal Volumes\t20GB\t15GB (75%)';
    expect(reclaimableBytes(tabs)).toBe(4 * 1024 ** 3);
  });

  it('is zero when nothing is reclaimable', () => {
    expect(reclaimableBytes('Images\t298MB\t0B (0%)\nContainers\t0B\t0B')).toBe(0);
  });

  it('leaves volumes out, since the prune never touches them', () => {
    expect(reclaimableBytes(DF)).toBe(4 * 1024 ** 3 + 50 * 1024 ** 2);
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
    expect(system?.size).toBe(Math.round(7.864 * 1024 ** 3));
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

// Shape of `docker system df -v --format json` from Docker 29.
const DF_JSON = JSON.stringify({
  Volumes: [
    { Name: 'a1b2', Links: '0', Size: '713.7MB', Labels: 'com.docker.volume.anonymous=' },
    { Name: 'used', Links: '1', Size: '2GB', Labels: 'com.docker.volume.anonymous=' },
    { Name: 'empty', Links: '0', Size: '0B', Labels: 'com.docker.volume.anonymous=' },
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

describe('unusedAnonymousVolumes', () => {
  it('keeps only unused anonymous volumes with a size, never a named one', () => {
    expect(unusedAnonymousVolumes(DF_JSON)).toEqual([
      { name: 'a1b2', size: Math.round(713.7 * 1024 ** 2) },
    ]);
  });

  it('is empty for output it cannot read', () => {
    expect(unusedAnonymousVolumes('Images\t1GB\t0B')).toEqual([]);
  });
});

describe('DockerScanner anonymous volumes', () => {
  it('offers each unused anonymous volume as its own irreversible item', async () => {
    vi.mocked(commandExists).mockResolvedValue(true);
    vi.mocked(run).mockImplementation(async (command) => ({
      stdout: command.startsWith('docker system df -v') ? DF_JSON : '',
      stderr: '',
      code: 0,
    }));
    const volumes = (await new DockerScanner().scan()).filter((r) =>
      r.path.startsWith('docker:volume:'),
    );
    expect(volumes.map((v) => [v.path, v.irreversible])).toEqual([['docker:volume:a1b2', true]]);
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

  it('books nothing when docker refuses the removal, as for a volume back in use', async () => {
    vi.mocked(run).mockResolvedValue({ stdout: '', stderr: 'volume is in use', code: 1 });
    const { freed, errors } = await new DockerScanner().clean([
      { path: 'docker:volume:a1b2', size: 5, label: 'v', category: 'docker', risk: 'risky' },
    ]);
    expect(freed).toBe(0);
    expect(errors.join()).toContain('volume is in use');
  });
});
