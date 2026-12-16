import path from 'node:path';
import type { CleanResult, ScanResult } from '../types.js';
import { commandExists, run, shellQuote } from '../utils/exec.js';
import { getSize, pathExists } from '../utils/fs.js';
import { HOME } from '../utils/paths.js';
import { IncompleteRemovalError, addFailure } from '../utils/removal.js';
import { BaseScanner } from './base-scanner.js';

// docker prints sizes in decimal units (kB, MB, GB), as its own docs show ("632.1 kB").
const SIZE_MULTIPLIERS: Record<string, number> = {
  B: 1,
  KB: 1e3,
  MB: 1e6,
  GB: 1e9,
  TB: 1e12,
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

/** What `docker system prune` says it removed: its last "Total reclaimed space" line, or 0 without one. */
export function prunedBytes(pruneOutput: string): number {
  const lines = [
    ...pruneOutput.matchAll(/^Total reclaimed space:\s*(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|TB)\s*$/gim),
  ];
  const last = lines.at(-1);
  return last ? Math.round(toBytes(last[1]!, last[2]!)) : 0;
}

const VOLUME_PREFIX = 'docker:volume:';

const ANONYMOUS_LABEL = 'com.docker.volume.anonymous=';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Unused anonymous volumes in `docker system df -v --format json` output: no label but the anonymous one,
 * no container linked. Anything that does not have that exact shape is left out, never guessed at.
 */
export function unusedAnonymousVolumes(dfJson: string): Array<{ name: string; size: number }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(dfJson);
  } catch {
    return [];
  }
  const volumes = isRecord(parsed) ? parsed.Volumes : undefined;
  if (!Array.isArray(volumes)) return [];
  return volumes.flatMap((v: unknown) => {
    if (!isRecord(v)) return [];
    const { Name, Links, Size, Labels } = v;
    if (typeof Name !== 'string' || !Name || typeof Size !== 'string') return [];
    if (Labels !== ANONYMOUS_LABEL || (Links !== 0 && Links !== '0')) return [];
    const size = Size.match(/^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|TB)$/i);
    if (!size) return [];
    const bytes = Math.round(toBytes(size[1]!, size[2]!));
    return bytes > 0 ? [{ name: Name, size: bytes }] : [];
  });
}

export class DockerScanner extends BaseScanner {
  readonly name = 'Docker';
  readonly category = 'docker';
  readonly description =
    'Docker unused images, stopped containers, build cache; unused anonymous volumes, picked by hand (named volumes are kept)';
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
            'docker system prune -a -f — unused images, stopped containers, build cache. The prune never touches volumes.',
        });
      }
    }

    const volumes =
      code === 0 ? await run('docker system df -v --format json', { timeout: 30_000 }) : undefined;
    if (volumes?.code === 0) {
      for (const v of unusedAnonymousVolumes(volumes.stdout)) {
        results.push({
          path: `${VOLUME_PREFIX}${v.name}`,
          size: v.size,
          label: `Unused anonymous volume ${v.name.slice(0, 12)}`,
          category: this.category,
          risk: this.risk,
          irreversible: true,
          byHand: true,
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
        if (dryRun) {
          result.freed += r.size;
          continue;
        }
        const { stdout, code, stderr } = await run('docker system prune -a -f', {
          timeout: 120_000,
        });
        if (code !== 0) {
          addFailure(result, 'docker prune', new IncompleteRemovalError(stderr));
          continue;
        }
        result.freed += prunedBytes(stdout);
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
