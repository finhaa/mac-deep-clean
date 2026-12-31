import path from 'node:path';
import type { ScanResult } from '../types.js';
import { getSize, isDirectory, listDir, pathExists } from '../utils/fs.js';
import { HOME, UV_CACHE_DIRS } from '../utils/paths.js';
import { BaseScanner } from './base-scanner.js';

// pre-commit keeps more than cache in its folder, so no unattended run may take it.
const PRE_COMMIT = {
  risk: 'moderate',
  byHand: true,
  description: "Also holds pre-commit's patch* backups of unstaged changes; --yes never removes it",
} as const;

const POETRY = {
  risk: 'moderate',
  byHand: true,
  description: "Also holds the virtualenvs of Poetry's projects; --yes never removes it",
} as const;

const DENO = {
  risk: 'moderate',
  byHand: true,
  description: 'Also holds the localStorage and KV data of Deno programs; --yes never removes it',
} as const;

const PNPM_LINKED =
  'Projects link into its links folder; run `pnpm store prune` to trim it, mac-deep-clean never deletes it';

export class DevCacheScanner extends BaseScanner {
  readonly name = 'Developer Caches';
  readonly category = 'dev-cache';
  readonly description = 'pnpm store, npm cache, yarn cache, cargo, go, etc.';
  readonly risk = 'safe' as const;

  async scan(): Promise<ScanResult[]> {
    const targets: Array<{ rel: string; label: string; pnpm?: boolean } & Partial<ScanResult>> = [
      // The package managers link or clone store files into projects, which keep them after the delete.
      { rel: 'Library/pnpm/store', label: 'pnpm store', atMost: true, pnpm: true },
      { rel: '.pnpm-store', label: 'pnpm store (legacy)', atMost: true, pnpm: true },
      { rel: '.npm/_cacache', label: 'npm cache' },
      { rel: 'Library/Caches/Yarn', label: 'Yarn cache' },
      { rel: '.cache/yarn', label: 'Yarn cache (xdg)' },
      { rel: '.cargo/registry/cache', label: 'Cargo registry cache' },
      { rel: '.cargo/registry/src', label: 'Cargo registry src' },
      { rel: 'go/pkg/mod/cache', label: 'Go module cache' },
      { rel: 'Library/Caches/go-build', label: 'Go build cache' },
      { rel: '.gradle/caches', label: 'Gradle caches' },
      { rel: '.m2/repository', label: 'Maven repository', risk: 'moderate' },
      { rel: 'Library/Caches/pip', label: 'pip cache' },
      { rel: 'Library/Caches/pypoetry', label: 'Poetry cache', ...POETRY },
      ...UV_CACHE_DIRS.map((rel) => ({
        rel,
        label: `uv cache (~/${rel})`,
        description: 'Run `uv cache clean` to clear it; mac-deep-clean never deletes it',
        cleanable: false,
      })),
      { rel: '.bun/install/cache', label: 'Bun cache', atMost: true },
      { rel: 'Library/Caches/deno', label: 'Deno cache', ...DENO },
      { rel: 'Library/Caches/CocoaPods', label: 'CocoaPods cache' },
      { rel: '.cocoapods/repos', label: 'CocoaPods repos', risk: 'moderate' },
      { rel: 'Library/Caches/pre-commit', label: 'pre-commit cache', ...PRE_COMMIT },
      { rel: '.cache/pre-commit', label: 'pre-commit cache (xdg)', ...PRE_COMMIT },
      { rel: 'Library/Caches/Composer', label: 'Composer cache' },
      { rel: 'Library/Caches/Bazel', label: 'Bazel cache' },
      { rel: '.terraform.d/plugin-cache', label: 'Terraform plugin cache' },
    ];

    const results: ScanResult[] = [];
    for (const t of targets) {
      const target = path.join(HOME, t.rel);
      if (!(await pathExists(target))) continue;
      const size = await getSize(target);
      if (size < 10 * 1024 * 1024) continue;
      const linked = t.pnpm && (await projectsLinkInto(target));
      results.push({
        path: target,
        size,
        label: t.label,
        category: this.category,
        risk: t.risk ?? 'safe',
        description: linked ? PNPM_LINKED : (t.description ?? t.label),
        cleanable: linked ? false : t.cleanable,
        atMost: t.atMost,
        byHand: t.byHand,
      });
    }
    return results;
  }
}

// pnpm's global virtual store keeps packages in <store>/v<N>/links, and projects' node_modules are symlinks there.
async function projectsLinkInto(store: string): Promise<boolean> {
  for (const name of await listDir(store)) {
    if (await isDirectory(path.join(store, name, 'links'))) return true;
  }
  return false;
}
