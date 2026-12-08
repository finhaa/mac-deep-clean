import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// The classification reads HOME when paths.js loads, so pin it before any import.
const HOME = vi.hoisted(() => {
  process.env.HOME = '/Users/testuser';
  return '/Users/testuser';
});

import {
  addAppManagementWarning,
  addPermissionWarning,
  flushWarnings,
  hasWarnings,
} from './warnings.js';

const MB = 1024 * 1024;
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

describe('permission warnings', () => {
  it('stay quiet below the noise threshold', () => {
    addPermissionWarning(path.join(HOME, 'Library/Mail'), 99 * MB);
    expect(hasWarnings()).toBe(true);
    expect(flushWarnings()).toEqual([]);
    expect(hasWarnings()).toBe(false);
  });

  it('point to Full Disk Access for ~/Library paths', () => {
    addPermissionWarning(path.join(HOME, 'Library/Mail'), 150 * MB);
    const [message] = flushWarnings();
    expect(message).toContain('Full Disk Access');
    expect(message).toContain('~/Library/Mail');
  });

  it('classify by whole folders, not by a shared name prefix', () => {
    addPermissionWarning(`${HOME}ael/Library/Mail`, 150 * MB);
    addPermissionWarning('/LibraryX/cache', 150 * MB);
    addPermissionWarning('/usrlocal/x', 150 * MB);
    addPermissionWarning(`${HOME}/LibraryBackup/x`, 150 * MB);
    const messages = flushWarnings();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('4 other path(s) were unreadable');
  });

  it
    .skipIf(isRoot)
    .each(['/Library/Caches/x', '/private/var/db/x', '/System/Library/x', '/usr/local/x'])(
    'send %s to sudo',
    (target) => {
      addPermissionWarning(target, 150 * MB);
      const [message] = flushWarnings();
      expect(message).toContain('root-owned');
    },
  );

  it('show a sibling of HOME in full instead of cutting it to ~...', () => {
    addPermissionWarning(`${HOME}ael/data`, 150 * MB);
    const [message] = flushWarnings();
    expect(message).toContain(`${HOME}ael/data`);
    expect(message).not.toContain('~ael');
  });

  it.skipIf(isRoot)('point to sudo for system paths', () => {
    addPermissionWarning('/Library/Caches/com.example', 150 * MB);
    const [message] = flushWarnings();
    expect(message).toContain('root-owned');
    expect(message).toContain('sudo');
  });

  it('report anything else as unreadable and list at most three paths', () => {
    for (const n of [1, 2, 3, 4, 5]) addPermissionWarning(`/Volumes/disk/dir${n}`, 30 * MB);
    const [message] = flushWarnings();
    expect(message).toContain('5 other path(s) were unreadable');
    expect(message).toContain('(+2 more)');
  });

  it.each([
    ['Full Disk Access', () => path.join(HOME, 'Library/Mail')],
    ['unreadable', () => '/Volumes/disk/dir'],
  ])('draw the noise line at exactly 100 MB for the %s bucket', (text, target) => {
    addPermissionWarning(target(), 100 * MB - 1);
    expect(flushWarnings()).toEqual([]);
    addPermissionWarning(target(), 100 * MB);
    const [message] = flushWarnings();
    expect(message).toContain(text);
  });

  it.skipIf(isRoot)('draw the noise line at exactly 100 MB for the sudo bucket', () => {
    addPermissionWarning('/Library/Caches/x', 100 * MB - 1);
    expect(flushWarnings()).toEqual([]);
    addPermissionWarning('/Library/Caches/x', 100 * MB);
    expect(flushWarnings()[0]).toContain('root-owned');
  });

  it('add up the bytes of several paths against the noise line', () => {
    addPermissionWarning('/Volumes/disk/a', 60 * MB);
    addPermissionWarning('/Volumes/disk/b', 40 * MB);
    expect(flushWarnings()[0]).toContain('2 other path(s) were unreadable');
  });

  it('list every path when there are exactly three and say nothing more', () => {
    for (const n of [1, 2, 3]) addPermissionWarning(`/Volumes/disk/dir${n}`, 50 * MB);
    const [message] = flushWarnings();
    const listed = message?.split('\n').filter((line) => line.includes('/Volumes/disk/dir'));
    expect(listed).toHaveLength(3);
    expect(message).not.toContain('more)');
  });

  it('list three of four paths and count the one left out', () => {
    for (const n of [1, 2, 3, 4]) addPermissionWarning(`/Volumes/disk/dir${n}`, 50 * MB);
    const [message] = flushWarnings();
    const listed = message?.split('\n').filter((line) => line.includes('/Volumes/disk/dir'));
    expect(listed).toHaveLength(3);
    expect(message).toContain('(+1 more)');
  });

  it('list a repeated path once', () => {
    for (let i = 0; i < 4; i++) addPermissionWarning('/Volumes/disk/same', 50 * MB);
    const [message] = flushWarnings();
    expect(message?.split('/Volumes/disk/same')).toHaveLength(2);
    expect(message).not.toContain('more)');
  });

  it('print a path with control characters as plain text', () => {
    addPermissionWarning('/Volumes/disk/evil\u001b[2Jname', 150 * MB);
    const [message] = flushWarnings();
    expect(message).toContain('evil');
    expect(message).not.toContain('\u001b[2J');
  });

  it('are cleared once flushed', () => {
    addPermissionWarning('/Volumes/disk/x', 500 * MB);
    flushWarnings();
    expect(flushWarnings()).toEqual([]);
  });
});

describe('App Management warnings', () => {
  const bundle = '/Volumes/disk/cache/Some.app';

  it('name the bundle and point to the App Management setting, with no size threshold', () => {
    addAppManagementWarning(`${bundle}/Contents/MacOS`);
    const [message] = flushWarnings();
    expect(message).toContain('1 .app bundle(s)');
    expect(message).toContain(bundle);
    expect(message).not.toContain('Contents');
    expect(message).toContain('Privacy & Security → App Management');
  });

  it('name the outermost bundle when one sits inside another', () => {
    addAppManagementWarning(`${bundle}/Contents/Helpers/Inner.app/Contents`);
    const [message] = flushWarnings();
    expect(message).toContain(bundle);
    expect(message).not.toContain('Inner');
  });

  it('count a bundle once however many of its paths failed', () => {
    addAppManagementWarning(`${bundle}/Contents`);
    addAppManagementWarning(`${bundle}/Resources`);
    addAppManagementWarning(bundle);
    const [message] = flushWarnings();
    expect(message).toContain('1 .app bundle(s)');
    expect(message?.split(bundle)).toHaveLength(2);
  });

  it('ignore a path that is in no bundle', () => {
    for (const p of ['/Volumes/disk/x', '/Volumes/disk/my.application/y', '/Volumes/disk/.app/y']) {
      addAppManagementWarning(p);
    }
    expect(hasWarnings()).toBe(false);
  });

  it('match the extension whatever its case', () => {
    addAppManagementWarning('/Volumes/disk/Shout.APP/Contents');
    expect(flushWarnings()[0]).toContain('/Volumes/disk/Shout.APP');
  });

  it('come before the Full Disk Access warning and stand beside it', () => {
    addPermissionWarning(path.join(HOME, 'Library/Mail'), 150 * MB);
    addAppManagementWarning(`${bundle}/Contents`);
    const messages = flushWarnings();
    expect(messages).toHaveLength(2);
    expect(messages[0]).toContain('App Management');
    expect(messages[1]).toContain('Full Disk Access');
  });
});
