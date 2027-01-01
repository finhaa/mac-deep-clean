import { describe, expect, it } from 'vitest';
import { CACHES } from './cache-list.js';
import { HOME, isProtectedPath } from './paths.js';

const paths = CACHES.map((cache) => cache.path);

describe('the list of clean --caches', () => {
  it.each([
    'blob_storage',
    'logs',
    'Service Worker',
    'User',
    'Local Storage',
    'IndexedDB',
    'virtualenvs',
    'store',
    'links',
  ])('never takes a folder called %s', (name) => {
    expect(paths.filter((entry) => entry.split('/').includes(name))).toEqual([]);
  });

  it.each([
    'Library/pnpm',
    '.pnpm-store',
    '.bun',
    '.terraform.d',
    '.cache/uv',
    'Library/Caches/uv',
    '.cache/yarn',
    'Library/Caches/Yarn',
    '.cache/pre-commit',
    'Library/Caches/pre-commit',
    'Library/Caches/deno',
    'Library/Caches/pypoetry/virtualenvs',
    'Library/Caches/ms-playwright',
    '.m2',
    '.cocoapods',
  ])('takes neither %s, nor a folder in it or above it', (kept) => {
    const touches = (entry: string) =>
      `${entry}/`.startsWith(`${kept}/`) || `${kept}/`.startsWith(`${entry}/`);
    expect(paths.filter(touches)).toEqual([]);
  });

  it('takes from the data folder of an app only folders with a cache name', () => {
    const inside = CACHES.filter(({ path, data }) => data && path.startsWith(`${data}/`));
    const names = new Set(inside.map(({ path }) => path.split('/').at(-1)));
    expect([...names].sort()).toEqual(['Cache', 'CachedData', 'Code Cache', 'GPUCache']);
  });

  it('names what uses each folder, lists none twice and none inside another', () => {
    for (const { path, app, tools } of CACHES) expect(app ?? tools, path).toBeTruthy();
    const nested = paths.filter((a, i) =>
      paths.some((b, j) => i !== j && `${a}/`.startsWith(`${b}/`)),
    );
    expect(nested).toEqual([]);
  });

  it('holds only plain paths below home that the delete guard lets through', () => {
    for (const entry of paths) {
      expect(entry).not.toMatch(/^\/|\.\.|\/$/);
      expect(isProtectedPath(`${HOME}/${entry}`), entry).toBe(false);
    }
  });
});
