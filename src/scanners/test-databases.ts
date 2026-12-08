import type { CleanResult, ScanResult } from '../types.js';
import { asInvokingUser, run, shellQuote } from '../utils/exec.js';
import { addFailure } from '../utils/removal.js';
import { BaseScanner } from './base-scanner.js';

const PREFIX = 'postgres:';
const MIN_SIZE = 1024 * 1024;

/** A database whose name has `test` as a word: parse_test_lead, api_x_test, my-app-test. */
export const TEST_DB = /(^|[_-])test([_-]|$)/i;

// Never the server the shell happens to name: this scanner only ever means the local one.
const LOCAL_SERVER =
  'env -u PGHOST -u PGHOSTADDR -u PGPORT -u PGSERVICE -u PGSERVICEFILE -u PGDATABASE';

// A database someone is connected to is in use, so it is not offered; dropdb would refuse it anyway.
const LIST_SQL = `select d.datname, pg_database_size(d.datname) from pg_database d where not d.datistemplate and d.datname !~ '[[:cntrl:]]' and not exists (select 1 from pg_stat_activity a where a.datname = d.datname)`;

function isDroppableTestName(name: string): boolean {
  return TEST_DB.test(name) && !name.startsWith('-') && !/\p{Cc}/u.test(name);
}

/** `name|bytes` lines from psql -At into the test databases worth offering. */
export function testDatabases(psqlOutput: string): Array<{ name: string; size: number }> {
  return psqlOutput.split('\n').flatMap((line) => {
    const cut = line.lastIndexOf('|');
    const name = line.slice(0, cut);
    const size = Number(line.slice(cut + 1));
    if (cut <= 0 || !isDroppableTestName(name) || !Number.isFinite(size) || size < MIN_SIZE) {
      return [];
    }
    return [{ name, size }];
  });
}

export class TestDatabasesScanner extends BaseScanner {
  readonly name = 'Local Test Databases';
  readonly category = 'test-databases';
  readonly description =
    'Postgres databases on this Mac named like test runs left them (parse_test_x, api_x_test) that nobody is connected to';
  readonly risk = 'risky' as const;

  async scan(): Promise<ScanResult[]> {
    const { stdout, code } = await run(
      asInvokingUser(`${LOCAL_SERVER} psql -w -X -At -d postgres -c ${shellQuote(LIST_SQL)}`),
      { timeout: 5000 },
    );
    if (code !== 0) return [];
    return testDatabases(stdout).map((db) => ({
      path: `${PREFIX}${db.name}`,
      size: db.size,
      label: `Postgres database ${db.name}`,
      category: this.category,
      risk: this.risk,
      irreversible: true,
      byHand: true,
      description: `dropdb ${db.name} on the local server; refused if a client has connected since the scan`,
    }));
  }

  override async clean(results: ScanResult[], dryRun = false): Promise<CleanResult> {
    const result: CleanResult = { freed: 0, errors: [] };
    for (const r of results) {
      const name = r.path.slice(PREFIX.length);
      if (!r.path.startsWith(PREFIX) || !isDroppableTestName(name)) {
        addFailure(result, r.path, new Error('not a test database'));
        continue;
      }
      if (!dryRun) {
        const { code, stderr } = await run(
          asInvokingUser(`${LOCAL_SERVER} dropdb -w ${shellQuote(name)}`),
          {
            timeout: 60_000,
          },
        );
        if (code !== 0) {
          addFailure(result, r.path, new Error(stderr.trim()));
          continue;
        }
      }
      result.freed += r.size;
    }
    return result;
  }
}
