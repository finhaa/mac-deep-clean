import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../utils/exec.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/exec.js')>()),
  run: vi.fn(),
}));

import type { ScanResult } from '../types.js';
import { run } from '../utils/exec.js';
import { TestDatabasesScanner, testDatabases } from './test-databases.js';

const MB = 1024 * 1024;
const PSQL = [
  `parse|${20_000 * MB}`,
  `parse_test_lead_r29|${50 * MB}`,
  `api_868mhrgyj_effdate_test|${51 * MB}`,
  `martin_undo_test|${1400 * MB}`,
  `eddy-for-students-api-test|${8 * MB}`,
  `contest_results|${9 * MB}`,
  `latest|${9 * MB}`,
  `parse_tiny_test|${MB - 1}`,
  `postgres|${8 * MB}`,
  '',
].join('\n');

function item(name: string): ScanResult {
  return {
    path: `postgres:${name}`,
    size: 7,
    label: name,
    category: 'test-databases',
    risk: 'risky',
  };
}

beforeEach(() => {
  vi.mocked(run).mockReset();
});

describe('testDatabases', () => {
  it('keeps databases with test as a word in their name and drops the rest', () => {
    expect(testDatabases(PSQL).map((d) => d.name)).toEqual([
      'parse_test_lead_r29',
      'api_868mhrgyj_effdate_test',
      'martin_undo_test',
      'eddy-for-students-api-test',
    ]);
  });
});

describe('TestDatabasesScanner', () => {
  it('offers each test database by hand only, flagged as data loss', async () => {
    vi.mocked(run).mockResolvedValue({ stdout: PSQL, stderr: '', code: 0 });
    const [first] = await new TestDatabasesScanner().scan();
    expect(first).toMatchObject({
      path: 'postgres:parse_test_lead_r29',
      size: 50 * MB,
      risk: 'risky',
      irreversible: true,
      byHand: true,
    });
  });

  it('offers nothing when no local server answers', async () => {
    vi.mocked(run).mockResolvedValue({ stdout: '', stderr: 'connection refused', code: 2 });
    expect(await new TestDatabasesScanner().scan()).toEqual([]);
  });

  it('drops each picked database, and none on a dry run', async () => {
    vi.mocked(run).mockResolvedValue({ stdout: '', stderr: '', code: 0 });
    expect((await new TestDatabasesScanner().clean([item('api_x_test')], true)).freed).toBe(7);
    expect(run).not.toHaveBeenCalled();
    const { freed, errors } = await new TestDatabasesScanner().clean([item('api_x_test')]);
    expect(errors).toEqual([]);
    expect(freed).toBe(7);
    expect(vi.mocked(run).mock.calls.map(([c]) => c)).toEqual(["dropdb 'api_x_test'"]);
  });

  it('never drops a database whose name is not a test one or reads as an option', async () => {
    vi.mocked(run).mockResolvedValue({ stdout: '', stderr: '', code: 0 });
    const { freed, errors } = await new TestDatabasesScanner().clean([
      item('parse'),
      item('-test'),
    ]);
    expect(freed).toBe(0);
    expect(errors).toHaveLength(2);
    expect(run).not.toHaveBeenCalled();
  });

  it('books nothing for a database the server refuses to drop', async () => {
    vi.mocked(run).mockResolvedValue({
      stdout: '',
      stderr: 'database "api_x_test" is being accessed by other users\n',
      code: 1,
    });
    const { freed, errors, incomplete } = await new TestDatabasesScanner().clean([
      item('api_x_test'),
    ]);
    expect(freed).toBe(0);
    expect(incomplete).toBeUndefined();
    expect(errors).toEqual([
      'postgres:api_x_test: database "api_x_test" is being accessed by other users',
    ]);
  });
});
