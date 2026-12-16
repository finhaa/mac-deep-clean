import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spin = vi.hoisted(() => ({
  failed: [] as string[],
  succeeded: [] as string[],
  warned: [] as string[],
}));

vi.mock('ora', () => {
  const record = (list: string[]) => (text: string) => {
    list.push(text);
    return spinner;
  };
  const spinner = {
    start: () => spinner,
    succeed: record(spin.succeeded),
    warn: record(spin.warned),
    fail: record(spin.failed),
  };
  return { default: () => spinner };
});
vi.mock('@inquirer/prompts', () => ({ checkbox: vi.fn(), confirm: vi.fn() }));
vi.mock('../scanners/index.js', () => ({ getAllScanners: vi.fn() }));

import { checkbox, confirm } from '@inquirer/prompts';
import { getAllScanners } from '../scanners/index.js';
import { setTerminal } from '../testing/terminal.js';
import type { Risk, ScanResult } from '../types.js';
import { addAppManagementWarning } from '../utils/warnings.js';
import { cleanCommand } from './clean.js';

function item(category: string, risk: Risk, label = `${category}-item`): ScanResult {
  return { path: `/tmp/mdc-wiring/${label}`, size: 1000, label, category, risk };
}

function fakeScanner(category: string, risk: Risk, items: ScanResult[]) {
  return {
    name: category,
    category,
    description: category,
    risk,
    scan: vi.fn(async () => items),
    clean: vi.fn(async (done: ScanResult[], _dryRun?: boolean) => ({
      freed: done.reduce((s, r) => s + r.size, 0),
      errors: [] as string[],
    })),
  };
}

let safe: ReturnType<typeof fakeScanner>;
let moderate: ReturnType<typeof fakeScanner>;
let risky: ReturnType<typeof fakeScanner>;
let mixed: ReturnType<typeof fakeScanner>;

beforeEach(() => {
  spin.failed.length = 0;
  spin.succeeded.length = 0;
  spin.warned.length = 0;
  vi.mocked(checkbox).mockClear();
  vi.mocked(confirm).mockClear();
  setTerminal(true);
  safe = fakeScanner('safe-cat', 'safe', [item('safe-cat', 'safe')]);
  moderate = fakeScanner('moderate-cat', 'moderate', [item('moderate-cat', 'moderate')]);
  risky = fakeScanner('risky-cat', 'risky', [item('risky-cat', 'risky')]);
  mixed = fakeScanner('mixed-cat', 'safe', [
    item('mixed-cat', 'safe', 'mixed-safe'),
    item('mixed-cat', 'risky', 'mixed-risky'),
  ]);
  vi.mocked(getAllScanners).mockReturnValue([safe, moderate, risky, mixed] as never);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

const cleanedLabels = (s: ReturnType<typeof fakeScanner>) =>
  s.clean.mock.calls.flatMap(([items]) => items.map((i) => i.label));

describe('cleanCommand --yes', () => {
  it('cleans only safe items and never touches moderate or risky ones', async () => {
    await cleanCommand({ yes: true });

    expect(cleanedLabels(safe)).toEqual(['safe-cat-item']);
    expect(moderate.clean).not.toHaveBeenCalled();
    expect(risky.clean).not.toHaveBeenCalled();
  });

  it('does not even scan a risky scanner unless asked', async () => {
    await cleanCommand({ yes: true });
    expect(risky.scan).not.toHaveBeenCalled();
  });

  it('drops a risky item reported by a scanner that is itself safe', async () => {
    await cleanCommand({ yes: true });
    expect(cleanedLabels(mixed)).toEqual(['mixed-safe']);
  });

  it('cleans moderate and risky items too when --risky is passed', async () => {
    await cleanCommand({ yes: true, risky: true });

    expect(cleanedLabels(moderate)).toEqual(['moderate-cat-item']);
    expect(cleanedLabels(risky)).toEqual(['risky-cat-item']);
    expect(cleanedLabels(mixed)).toEqual(['mixed-safe', 'mixed-risky']);
  });

  it('treats an explicit --category as the opt-in, even for a risky scanner', async () => {
    await cleanCommand({ yes: true, category: 'risky-cat' });

    expect(cleanedLabels(risky)).toEqual(['risky-cat-item']);
    expect(safe.scan).not.toHaveBeenCalled();
    expect(safe.clean).not.toHaveBeenCalled();
  });
});

describe('cleanCommand --yes with irreversible categories', () => {
  const backups = () =>
    fakeScanner('ios-backups', 'moderate', [
      { ...item('ios-backups', 'moderate'), irreversible: true },
    ]);

  it('does not delete them for a broad --risky', async () => {
    const b = backups();
    vi.mocked(getAllScanners).mockReturnValue([safe, b] as never);
    await cleanCommand({ yes: true, risky: true });
    expect(b.clean).not.toHaveBeenCalled();
    expect(safe.clean).toHaveBeenCalledTimes(1);
  });

  it('deletes them when the category is named', async () => {
    const b = backups();
    vi.mocked(getAllScanners).mockReturnValue([safe, b] as never);
    await cleanCommand({ yes: true, category: 'ios-backups' });
    expect(cleanedLabels(b)).toEqual(['ios-backups-item']);
  });
});

describe('cleanCommand --yes skip message', () => {
  const logged = () =>
    vi
      .mocked(console.log)
      .mock.calls.map((c) => c.join(' '))
      .join('\n');
  const venv = () =>
    fakeScanner('project-artifacts', 'moderate', [
      { ...item('project-artifacts', 'moderate'), path: '/tmp/mdc-wiring/app/.venv' },
    ]);
  const backups = () =>
    fakeScanner('ios-backups', 'moderate', [
      { ...item('ios-backups', 'moderate'), irreversible: true },
    ]);

  it('says nothing when every item was picked', async () => {
    vi.mocked(getAllScanners).mockReturnValue([safe] as never);
    await cleanCommand({ yes: true });
    expect(logged()).not.toContain('Skipped');
  });

  it('offers --risky when it was not given', async () => {
    await cleanCommand({ yes: true });
    expect(logged()).toContain('Skipped 1 item(s) that are not safe');
    expect(logged()).toContain('or add --risky for the rest');
  });

  it('does not offer --risky when it was given', async () => {
    vi.mocked(getAllScanners).mockReturnValue([safe, backups()] as never);
    await cleanCommand({ yes: true, risky: true });
    expect(logged()).toContain(
      'Skipped 1 item(s) that are only picked by hand or need their own --category',
    );
    expect(logged()).not.toContain('--risky');
    expect(logged()).not.toContain('not safe');
  });

  it('tells the user how to pick the skipped items in every variant', async () => {
    await cleanCommand({ yes: true });
    expect(logged()).toContain('Run without --yes to pick them, or add --risky for the rest.');
    vi.mocked(console.log).mockClear();
    vi.mocked(getAllScanners).mockReturnValue([safe, backups()] as never);
    await cleanCommand({ yes: true, risky: true });
    expect(logged()).toContain('Run without --yes to pick them.');
    vi.mocked(console.log).mockClear();
    vi.mocked(getAllScanners).mockReturnValue([venv()] as never);
    await cleanCommand({ yes: true, category: 'project-artifacts' });
    expect(logged()).toContain('Run without --yes to pick them.');
  });

  it('gives the category wording when --risky and --category are both given', async () => {
    vi.mocked(getAllScanners).mockReturnValue([venv()] as never);
    await cleanCommand({ yes: true, risky: true, category: 'project-artifacts' });
    expect(logged()).toContain('Skipped 1 item(s) that are only picked by hand. Run without --yes');
    expect(logged()).not.toContain('their own --category');
    expect(logged()).not.toContain('--risky');
  });

  it('does not ask for a category that was given', async () => {
    vi.mocked(getAllScanners).mockReturnValue([venv()] as never);
    await cleanCommand({ yes: true, category: 'project-artifacts' });
    expect(logged()).toContain('Skipped 1 item(s) that are only picked by hand.');
    expect(logged()).not.toContain('--risky');
    expect(logged()).not.toContain('their own --category');
  });
});

describe('cleanCommand other paths', () => {
  it('passes dry-run through to every scanner clean', async () => {
    await cleanCommand({ yes: true, dryRun: true });
    expect(safe.clean).toHaveBeenCalledTimes(1);
    expect(safe.clean.mock.calls[0]?.[1]).toBe(true);
  });

  it('passes dryRun false on a real run', async () => {
    await cleanCommand({ yes: true });
    expect(safe.clean.mock.calls[0]?.[1]).toBe(false);
  });

  it('fails on an unknown category without scanning anything', async () => {
    await cleanCommand({ yes: true, category: 'nope' });

    expect(process.exitCode).toBe(1);
    for (const s of [safe, moderate, risky, mixed]) expect(s.scan).not.toHaveBeenCalled();
  });
});

describe('cleanCommand with items that have no measurable size', () => {
  const snapshot: ScanResult = {
    path: 'snapshots:one',
    size: 0,
    label: 'snapshot one',
    category: 'snap-cat',
    risk: 'moderate',
    virtual: true,
  };

  it('does not report "Nothing to clean" for a virtual item of size 0', async () => {
    const snaps = fakeScanner('snap-cat', 'moderate', [snapshot]);
    vi.mocked(getAllScanners).mockReturnValue([snaps] as never);

    await cleanCommand({ yes: true, category: 'snap-cat' });

    expect(cleanedLabels(snaps)).toEqual(['snapshot one']);
  });

  it('still hides a plain item of size 0, which is an empty folder', async () => {
    const empty = fakeScanner('empty-cat', 'safe', [
      {
        path: '/tmp/mdc-wiring/empty',
        size: 0,
        label: 'empty',
        category: 'empty-cat',
        risk: 'safe',
      },
    ]);
    vi.mocked(getAllScanners).mockReturnValue([empty] as never);

    await cleanCommand({ yes: true });

    expect(empty.clean).not.toHaveBeenCalled();
  });
});

const logged = () =>
  vi
    .mocked(console.log)
    .mock.calls.map((call) => call.join(' '))
    .join('\n');

describe('cleanCommand interactive', () => {
  beforeEach(() => {
    vi.mocked(checkbox).mockReset();
    vi.mocked(confirm).mockReset();
    vi.mocked(checkbox).mockResolvedValue([0] as never);
    vi.mocked(confirm).mockResolvedValue(true as never);
  });

  const choicesOf = (call: number) =>
    (vi.mocked(checkbox).mock.calls[call]?.[0] as unknown as { choices: { checked: boolean }[] })
      .choices;

  it('asks once per report and pre-ticks only the safe items', async () => {
    await cleanCommand({ risky: true });
    expect(vi.mocked(checkbox)).toHaveBeenCalledTimes(4);
    expect(choicesOf(0).map((c) => c.checked)).toEqual([true]);
    expect(choicesOf(1).map((c) => c.checked)).toEqual([false]);
    expect(choicesOf(3).map((c) => c.checked)).toEqual([true, false]);
  });

  it('does not offer risky items unless asked, not even from a safe scanner', async () => {
    await cleanCommand({});
    expect(vi.mocked(checkbox)).toHaveBeenCalledTimes(3);
    expect(choicesOf(2)).toHaveLength(1);
  });

  it('cleans what was picked once the user confirms', async () => {
    await cleanCommand({});
    expect(vi.mocked(confirm)).toHaveBeenCalledTimes(1);
    expect(cleanedLabels(safe)).toEqual(['safe-cat-item']);
    expect(cleanedLabels(moderate)).toEqual(['moderate-cat-item']);
    expect(cleanedLabels(mixed)).toEqual(['mixed-safe']);
  });

  it('defaults the confirmation to no', async () => {
    await cleanCommand({});
    expect(vi.mocked(confirm)).toHaveBeenCalledWith(expect.objectContaining({ default: false }));
  });

  it('cleans nothing when the user declines the confirmation', async () => {
    vi.mocked(confirm).mockResolvedValue(false as never);
    await cleanCommand({});
    for (const s of [safe, moderate, risky, mixed]) expect(s.clean).not.toHaveBeenCalled();
    expect(logged()).toContain('Cancelled');
  });

  it('does not ask for confirmation on a dry run', async () => {
    await cleanCommand({ dryRun: true });
    expect(vi.mocked(confirm)).not.toHaveBeenCalled();
    expect(safe.clean.mock.calls[0]?.[1]).toBe(true);
  });

  it('stops without asking to confirm when nothing was picked', async () => {
    vi.mocked(checkbox).mockResolvedValue([] as never);
    await cleanCommand({});
    expect(vi.mocked(confirm)).not.toHaveBeenCalled();
    for (const s of [safe, moderate, risky, mixed]) expect(s.clean).not.toHaveBeenCalled();
    expect(logged()).toContain('Nothing selected');
  });
});

describe('cleanCommand reporting', () => {
  it('lists items this tool cannot clean and never tries to clean them', async () => {
    const vm: ScanResult = { ...item('vm-cat', 'safe', 'VM disk'), cleanable: false };
    const vmScanner = fakeScanner('vm-cat', 'safe', [vm]);
    vi.mocked(getAllScanners).mockReturnValue([vmScanner, safe] as never);
    await cleanCommand({ yes: true });
    expect(logged()).toContain('Not cleanable by this tool');
    expect(logged()).toContain('VM disk');
    expect(vmScanner.clean).not.toHaveBeenCalled();
    expect(cleanedLabels(safe)).toEqual(['safe-cat-item']);
  });

  it('keeps cleaning the other categories when one scanner throws, and says so', async () => {
    safe.clean.mockRejectedValue(new Error('disk on fire'));
    await cleanCommand({ yes: true, risky: true });
    expect(cleanedLabels(moderate)).toEqual(['moderate-cat-item']);
    expect(logged()).toContain('disk on fire');
  });

  it('prints the errors a scanner returns and still says Done', async () => {
    safe.clean.mockResolvedValue({ freed: 10, errors: ['/x: EACCES'] });
    await cleanCommand({ yes: true });
    expect(logged()).toContain('/x: EACCES');
    expect(logged()).toContain('Done.');
  });

  it('strips terminal control characters from the errors it prints', async () => {
    safe.clean.mockResolvedValue({ freed: 0, errors: ['/x/\u001b[2K\rname: EACCES'] });
    await cleanCommand({ yes: true });
    expect(logged()).toContain('/x/?[2K?name: EACCES');
    expect(logged()).not.toContain('\u001b');
  });

  it('skips an item whose category no scanner owns instead of crashing', async () => {
    const stray = fakeScanner('stray', 'safe', [item('ghost', 'safe', 'ghost-item')]);
    vi.mocked(getAllScanners).mockReturnValue([stray, safe] as never);
    await cleanCommand({ yes: true });
    expect(stray.clean).not.toHaveBeenCalled();
    expect(cleanedLabels(safe)).toEqual(['safe-cat-item']);
    expect(logged()).toContain('Done.');
  });

  it('labels a dry run as one', async () => {
    await cleanCommand({ yes: true, dryRun: true });
    expect(logged()).toContain('dry run');
  });

  it('says there is nothing to clean when every scanner is empty', async () => {
    vi.mocked(getAllScanners).mockReturnValue([fakeScanner('empty', 'safe', [])] as never);
    await cleanCommand({ yes: true });
    expect(logged()).toContain('Nothing to clean');
  });
});

describe('cleanCommand output', () => {
  it('prints no control characters from the description of a not cleanable item', async () => {
    const info: ScanResult = {
      ...item('info-cat', 'safe', 'vm disk'),
      cleanable: false,
      description: 'vm\u001b[2Jz',
    };
    vi.mocked(getAllScanners).mockReturnValue([fakeScanner('info-cat', 'safe', [info])] as never);
    await cleanCommand({ yes: true });
    const out = vi
      .mocked(console.log)
      .mock.calls.map((c) => c.join(' '))
      .join('\n');
    expect(out).toContain('vm');
    expect(out).not.toContain('\u001b[2J');
  });
});

describe('cleanCommand terminal safety', () => {
  const EVIL = 'Evil\u001b[2K\rLabel';
  const logged = () =>
    vi
      .mocked(console.log)
      .mock.calls.map((c) => c.join(' '))
      .join('\n');

  it('strips control characters from the label of an item it cannot clean', async () => {
    const info = { ...item('safe-cat', 'safe', EVIL), cleanable: false as const };
    vi.mocked(getAllScanners).mockReturnValue([fakeScanner('safe-cat', 'safe', [info])] as never);
    await cleanCommand({ yes: true, dryRun: true });
    expect(logged()).toContain('Evil?[2K?Label');
    expect(logged()).not.toContain('\u001b[2K');
    expect(logged()).not.toContain('\r');
  });

  it('strips control characters from a label in the picker', async () => {
    vi.mocked(getAllScanners).mockReturnValue([
      fakeScanner('safe-cat', 'safe', [item('safe-cat', 'safe', EVIL)]),
    ] as never);
    vi.mocked(checkbox).mockReset();
    vi.mocked(checkbox).mockResolvedValue([] as never);
    await cleanCommand({});
    const { choices } = vi.mocked(checkbox).mock.calls[0]?.[0] as unknown as {
      choices: { name: string }[];
    };
    expect(choices[0]?.name).toContain('Evil?[2K?Label');
    expect(choices[0]?.name).not.toContain('\u001b[2K');
    expect(choices[0]?.name).not.toContain('\r');
  });

  it('strips control characters from the error a scanner throws, on the spinner and in the report', async () => {
    const broken = fakeScanner('safe-cat', 'safe', [item('safe-cat', 'safe')]);
    broken.clean.mockRejectedValue(new Error(`boom${EVIL}`));
    vi.mocked(getAllScanners).mockReturnValue([broken] as never);
    await cleanCommand({ yes: true });
    expect(spin.failed.join('\n')).toContain('boomEvil?[2K?Label');
    expect(spin.failed.join('\n')).not.toContain('\u001b[2K');
    expect(spin.failed.join('\n')).not.toContain('\r');
    expect(logged()).not.toContain('\u001b[2K');
    expect(logged()).not.toContain('\r');
  });
});

describe('cleanCommand --deep banner', () => {
  const STATE = 'Claude — IndexedDB (state)';
  const electron = () =>
    fakeScanner('electron', 'safe', [
      item('electron', 'safe', 'Claude — Cache'),
      { ...item('electron', 'risky', STATE), irreversible: true },
    ]);

  // What each banner promises, checked against what the run really did with the state item.
  const PROMISES: Record<
    string,
    (seen: { scanned: boolean; offered?: boolean; ticked?: boolean; cleaned: boolean }) => boolean
  > = {
    'leaves Electron out': (s) => !s.scanned,
    'stay hidden': (s) => s.scanned && s.offered !== true && !s.cleaned,
    'skips Electron app state': (s) => s.scanned && s.offered === undefined && !s.cleaned,
    'picks every Electron app state folder': (s) => s.cleaned,
    'will appear': (s) => s.offered === true && s.ticked === false,
  };

  it.each([
    { deep: true },
    { deep: true, risky: true },
    { deep: true, category: 'electron' },
    { deep: true, category: 'safe-cat' },
    { deep: true, yes: true },
    { deep: true, yes: true, risky: true },
    { deep: true, yes: true, category: 'electron' },
    { deep: true, yes: true, risky: true, category: 'electron' },
  ])('says what %j does with the state folders', async (options) => {
    const e = electron();
    vi.mocked(getAllScanners).mockReturnValue([safe, e] as never);
    vi.mocked(checkbox).mockReset();
    vi.mocked(checkbox).mockResolvedValue([] as never);

    await cleanCommand(options);

    const choices = vi
      .mocked(checkbox)
      .mock.calls.flatMap(
        (c) => (c[0] as unknown as { choices: { name: string; checked: boolean }[] }).choices,
      )
      .filter((c) => c.name.includes(STATE));
    const seen = {
      scanned: e.scan.mock.calls.length > 0,
      offered: options.yes ? undefined : choices.length > 0,
      ticked: choices[0]?.checked,
      cleaned: cleanedLabels(e).includes(STATE),
    };
    const banner = vi
      .mocked(console.log)
      .mock.calls.map((c) => c.join(' '))
      .find((line) => line.includes('DEEP mode'));
    const promised = Object.keys(PROMISES).filter((phrase) => banner?.includes(phrase));
    expect(promised, banner).toHaveLength(1);
    expect(PROMISES[promised[0] ?? '']?.(seen), `${banner} ${JSON.stringify(seen)}`).toBe(true);
  });
});

describe('cleanCommand without a terminal', () => {
  beforeEach(() => setTerminal(false));

  const errors = () => vi.mocked(console.error).mock.calls.map((c) => c.join(' '));

  it('refuses without --yes or --dry-run: one line, exit 1, nothing scanned or deleted', async () => {
    await cleanCommand({});

    expect(errors()).toEqual([
      'No terminal to pick in: pass --yes to take the default selection, or --dry-run to preview it.',
    ]);
    expect(process.exitCode).toBe(1);
    expect(console.log).not.toHaveBeenCalled();
    expect(vi.mocked(checkbox)).not.toHaveBeenCalled();
    for (const s of [safe, moderate, risky, mixed]) expect(s.scan).not.toHaveBeenCalled();
  });

  it('previews the default selection on --dry-run, with no prompt', async () => {
    await cleanCommand({ dryRun: true });

    expect(vi.mocked(checkbox)).not.toHaveBeenCalled();
    expect(vi.mocked(confirm)).not.toHaveBeenCalled();
    expect(cleanedLabels(safe)).toEqual(['safe-cat-item']);
    expect(cleanedLabels(mixed)).toEqual(['mixed-safe']);
    expect(moderate.clean).not.toHaveBeenCalled();
    expect(safe.clean.mock.calls[0]?.[1]).toBe(true);
    expect(logged()).toContain('Run in a terminal without --yes to pick them');
    expect(process.exitCode).toBeUndefined();
  });

  it('previews what --dry-run --risky would take', async () => {
    await cleanCommand({ dryRun: true, risky: true });
    expect(cleanedLabels(moderate)).toEqual(['moderate-cat-item']);
    expect(safe.clean.mock.calls[0]?.[1]).toBe(true);
  });

  it('still cleans for --yes', async () => {
    await cleanCommand({ yes: true });
    expect(cleanedLabels(safe)).toEqual(['safe-cat-item']);
    expect(safe.clean.mock.calls[0]?.[1]).toBe(false);
  });
});

describe('cleanCommand with a size a delete may not return in full', () => {
  const shared = (label: string): ScanResult => ({
    ...item('safe-cat', 'safe', label),
    atMost: true,
  });
  const only = (...items: ScanResult[]) => {
    const scanner = fakeScanner('safe-cat', 'safe', items);
    vi.mocked(getAllScanners).mockReturnValue([scanner] as never);
    return scanner;
  };

  it('says "up to" on the report, the choice, the selection, the prompt and the result', async () => {
    only(shared('pnpm store'));
    vi.mocked(checkbox).mockResolvedValue([0] as never);
    vi.mocked(confirm).mockResolvedValue(true as never);

    await cleanCommand({});

    const { choices } = vi.mocked(checkbox).mock.calls[0]?.[0] as unknown as {
      choices: { name: string }[];
    };
    expect(choices[0]?.name).toBe(`${'pnpm store'.padEnd(52)} up to 1000 B`);
    expect(logged()).toContain('(safe-cat) — up to 1000 B');
    expect(logged()).toContain('Selected: 1 item(s) — up to 1000 B to free');
    expect(vi.mocked(confirm)).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Proceed with cleanup? (up to 1000 B)' }),
    );
    expect(spin.succeeded).toContain('safe-cat: freed up to 1000 B');
    expect(logged()).toContain('Done. Freed up to 1000 B');
  });

  it('carries the mark into a total that holds one such item', async () => {
    only(item('safe-cat', 'safe', 'exact'), shared('shared'));
    await cleanCommand({ yes: true, dryRun: true });
    expect(logged()).toContain('Selected: 2 item(s) — up to 2.0 KB to free');
    expect(logged()).toContain('Done. Freed up to 2.0 KB (dry run)');
  });

  it('drops the mark from a size the cleanup measured, since it is no bound', async () => {
    only(shared('Homebrew cache')).clean.mockResolvedValue({
      freed: 500,
      errors: [],
      measured: true,
    } as never);
    await cleanCommand({ yes: true });
    expect(spin.succeeded).toContain('safe-cat: freed 500 B');
    expect(logged()).toContain('Done. Freed 500 B');
  });

  it('leaves exact sizes unmarked', async () => {
    await cleanCommand({ yes: true });
    expect([logged(), ...spin.succeeded].join('\n')).not.toContain('up to 1');
  });

  it('does not cut a long label shorter than an unmarked one', async () => {
    const label = `/Users/someone/${'deep/'.repeat(20)}node_modules`;
    only(item('safe-cat', 'safe', label), shared(label));
    vi.mocked(checkbox).mockResolvedValue([] as never);

    await cleanCommand({});

    const { choices } = vi.mocked(checkbox).mock.calls[0]?.[0] as unknown as {
      choices: { name: string }[];
    };
    expect(choices[1]?.name.slice(0, 53)).toBe(choices[0]?.name.slice(0, 53));
  });
});

describe('cleanCommand when a removal fails part way', () => {
  const NOT_FULLY = '1 item(s) not fully removed (some files may be gone)';
  const only = (freed: number) => {
    safe.clean.mockResolvedValue({
      freed,
      incomplete: 1,
      errors: ['/x: not fully removed (some files may be gone): EACCES'],
    } as never);
    vi.mocked(getAllScanners).mockReturnValue([safe] as never);
  };

  it('counts what was removed whole and names the rest without a number', async () => {
    only(2048);
    await cleanCommand({ yes: true });
    expect(spin.warned).toEqual([`safe-cat: freed 2.0 KB, ${NOT_FULLY}`]);
    expect(logged()).toContain(`Done. Freed 2.0 KB, ${NOT_FULLY}`);
    expect(logged()).toContain('/x: not fully removed (some files may be gone): EACCES');
  });

  it('claims no "freed 0 B" when nothing was removed whole', async () => {
    only(0);
    await cleanCommand({ yes: true });
    expect(spin.warned).toEqual([`safe-cat: ${NOT_FULLY}`]);
    expect(spin.succeeded.join('\n')).not.toContain('freed');
    expect(logged()).toContain(`Done. ${NOT_FULLY}`);
    expect(logged()).not.toContain('Freed 0 B');
  });

  it('adds the counts of every category into the last line', async () => {
    only(0);
    moderate.clean.mockResolvedValue({ freed: 0, incomplete: 2, errors: [] } as never);
    vi.mocked(getAllScanners).mockReturnValue([safe, moderate] as never);
    await cleanCommand({ yes: true, risky: true });
    expect(logged()).toContain('Done. 3 item(s) not fully removed (some files may be gone)');
  });
});

describe('cleanCommand warnings raised while removing', () => {
  const logged = () =>
    vi
      .mocked(console.log)
      .mock.calls.map((c) => c.join(' '))
      .join('\n');

  it('prints the App Management hint after the removal, once', async () => {
    safe.clean.mockImplementation(async () => {
      addAppManagementWarning('/tmp/mdc-wiring/Stuck.app/Contents');
      return { freed: 0, incomplete: 1, errors: ['/tmp/mdc-wiring/Stuck.app: EACCES'] } as never;
    });
    await cleanCommand({ yes: true });
    const out = logged();
    expect(out.split('App Management').length - 1).toBeGreaterThanOrEqual(1);
    expect(out.indexOf('App Management')).toBeGreaterThan(out.indexOf('Done.'));
    expect(out).toContain('Stuck.app');
  });

  it('prints nothing extra when the removal raised no warning', async () => {
    await cleanCommand({ yes: true });
    expect(logged()).not.toContain('Warnings:');
  });
});
