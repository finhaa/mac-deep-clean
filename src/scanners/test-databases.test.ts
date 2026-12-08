import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../utils/exec.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/exec.js')>()),
  run: vi.fn(),
}));

import type { ScanResult } from '../types.js';
import { run, shellQuote } from '../utils/exec.js';
import { TestDatabasesScanner, testDatabases } from './test-databases.js';

const MB = 1024 * 1024;
const LOCAL_SERVER =
  'env -u PGHOST -u PGHOSTADDR -u PGPORT -u PGSERVICE -u PGSERVICEFILE -u PGDATABASE';
const LIST_SQL =
  "select d.datname, pg_database_size(d.datname) from pg_database d where not d.datistemplate and d.datname !~ '[[:cntrl:]]' and not exists (select 1 from pg_stat_activity a where a.datname = d.datname)";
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

describe('testDatabases name rule', () => {
  const offered = (name: string) => testDatabases(`${name}|${5 * MB}`).map((d) => d.name);

  it.each(['test', 'Test', 'API_X_TEST', 'my_test', 'main_test_backup', 'pg-test'])(
    'offers %s',
    (name) => {
      expect(offered(name)).toEqual([name]);
    },
  );

  it.each(['latest', 'contest', 'attest_db', 'testing', 'test1', 'protest', '-test', 'postgres'])(
    'does not offer %s',
    (name) => {
      expect(offered(name)).toEqual([]);
    },
  );

  it('does not offer a name with a control character', () => {
    expect(offered('my_test_\tx')).toEqual([]);
    expect(offered('my_test_x\u007f')).toEqual([]);
    expect(offered('my_test_x')).toEqual(['my_test_x']);
  });

  it('offers a database of exactly 1 MiB and not one a byte short', () => {
    const out = testDatabases(`a_test|${MB}\nb_test|${MB - 1}`);
    expect(out.map((d) => d.name)).toEqual(['a_test']);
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

  it('lists only the local server: no ambient host, never a password prompt, nobody connected', async () => {
    vi.mocked(run).mockResolvedValue({ stdout: '', stderr: '', code: 0 });
    await new TestDatabasesScanner().scan();
    expect(vi.mocked(run).mock.calls[0]?.[0]).toBe(
      `${LOCAL_SERVER} psql -w -X -At -d postgres -c ${shellQuote(LIST_SQL)}`,
    );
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
    expect(vi.mocked(run).mock.calls.map(([c]) => c)).toEqual([
      `${LOCAL_SERVER} dropdb -w 'api_x_test'`,
    ]);
  });

  it('never drops a database whose name is not a test one, reads as an option or holds a control character', async () => {
    vi.mocked(run).mockResolvedValue({ stdout: '', stderr: '', code: 0 });
    const { freed, errors } = await new TestDatabasesScanner().clean([
      item('parse'),
      item('-test'),
      item('a_test\nb'),
    ]);
    expect(freed).toBe(0);
    expect(errors).toHaveLength(3);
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
