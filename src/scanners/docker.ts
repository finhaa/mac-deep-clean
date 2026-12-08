import path from 'node:path';
import type { CleanResult, ScanResult } from '../types.js';
import { commandExists, run, shellQuote } from '../utils/exec.js';
import { getSize, pathExists } from '../utils/fs.js';
import { HOME } from '../utils/paths.js';
import { IncompleteRemovalError, addFailure } from '../utils/removal.js';
import { BaseScanner } from './base-scanner.js';

const SIZE_MULTIPLIERS: Record<string, number> = {
  B: 1,
  KB: 1024,
  MB: 1024 ** 2,
  GB: 1024 ** 3,
  TB: 1024 ** 4,
};

function toBytes(value: string, unit: string): number {
  return Number.parseFloat(value) * (SIZE_MULTIPLIERS[unit.toUpperCase()] ?? 0);
}

// Volumes are skipped: the prune below never removes them, so they are not reclaimable here.
export function reclaimableBytes(dfOutput: string): number {
  let total = 0;
  for (const line of dfOutput.split('\n')) {
    if (/^Local Volumes/i.test(line)) continue;
    const match = line.match(/(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|TB)(?:\s*\(\d+%\))?\s*$/i);
    if (!match) continue;
    total += toBytes(match[1]!, match[2]!);
  }
  return Math.round(total);
}

const VOLUME_PREFIX = 'docker:volume:';

interface DfVolume {
  Name?: string;
  Links?: string | number;
  Size?: string;
  Labels?: string;
}

/** Unused anonymous volumes in `docker system df -v --format json` output; a named volume is never one. */
export function unusedAnonymousVolumes(dfJson: string): Array<{ name: string; size: number }> {
  let volumes: DfVolume[];
  try {
    volumes = (JSON.parse(dfJson) as { Volumes?: DfVolume[] }).Volumes ?? [];
  } catch {
    return [];
  }
  return volumes.flatMap((v) => {
    const size = v.Size?.match(/^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|TB)$/i);
    const anonymous = (v.Labels ?? '').split(',').includes('com.docker.volume.anonymous=');
    if (!v.Name || !anonymous || Number(v.Links) !== 0 || !size) return [];
    const bytes = Math.round(toBytes(size[1]!, size[2]!));
    return bytes > 0 ? [{ name: v.Name, size: bytes }] : [];
  });
}

export class DockerScanner extends BaseScanner {
  readonly name = 'Docker';
  readonly category = 'docker';
  readonly description =
    'Docker unused images, stopped containers, build cache, unused anonymous volumes (named volumes are kept)';
  readonly risk = 'risky' as const;

  async scan(): Promise<ScanResult[]> {
    if (!(await commandExists('docker'))) return [];

    const results: ScanResult[] = [];
    const { stdout, code } = await run('docker system df --format "{{.Type}}\t{{.Reclaimable}}"', {
      timeout: 10_000,
    });

    if (code === 0 && stdout.trim()) {
      const total = reclaimableBytes(stdout);
      if (total > 0) {
        results.push({
          path: 'docker:system',
          size: total,
          label: 'Docker system (unused images, stopped containers, build cache)',
          category: this.category,
          risk: this.risk,
          irreversible: true,
          description:
            'docker system prune -a -f — unused images, stopped containers, build cache. Volumes (databases) are kept.',
        });
      }
    }

    const volumes = await run('docker system df -v --format json', { timeout: 30_000 });
    if (volumes.code === 0) {
      for (const v of unusedAnonymousVolumes(volumes.stdout)) {
        results.push({
          path: `${VOLUME_PREFIX}${v.name}`,
          size: v.size,
          label: `Unused anonymous volume ${v.name.slice(0, 12)}`,
          category: this.category,
          risk: this.risk,
          irreversible: true,
          atMost: true,
          description: `docker volume rm ${v.name} — left by a removed container; may hold its data (a database without a named volume)`,
        });
      }
    }

    const vmPath = path.join(HOME, 'Library/Containers/com.docker.docker/Data/vms');
    if (await pathExists(vmPath)) {
      const size = await getSize(vmPath);
      if (size > 0) {
        results.push({
          path: vmPath,
          size,
          label: 'Docker VM disk (info only)',
          category: this.category,
          risk: this.risk,
          description:
            'Docker.raw only shrinks via Docker Desktop → Settings → Troubleshoot → Clean/Purge data. mac-deep-clean cannot reclaim this directly.',
          cleanable: false,
        });
      }
    }

    return results;
  }

  override async clean(results: ScanResult[], dryRun = false): Promise<CleanResult> {
    const result: CleanResult = { freed: 0, errors: [] };

    for (const r of results) {
      if (r.path === 'docker:system') {
        if (!dryRun) {
          const { code, stderr } = await run('docker system prune -a -f', {
            timeout: 120_000,
          });
          if (code !== 0) {
            addFailure(result, 'docker prune', new IncompleteRemovalError(stderr));
            continue;
          }
        }
        result.freed += r.size;
      } else if (r.path.startsWith(VOLUME_PREFIX)) {
        const name = r.path.slice(VOLUME_PREFIX.length);
        if (!dryRun) {
          const { code, stderr } = await run(`docker volume rm ${shellQuote(name)}`, {
            timeout: 30_000,
          });
          if (code !== 0) {
            addFailure(result, r.path, new Error(stderr.trim()));
            continue;
          }
        }
        result.freed += r.size;
      } else {
        result.errors.push(
          `${r.path}: skipped — reset Docker Desktop VM via Docker Desktop app to reclaim`,
        );
      }
    }

    return result;
  }
}
