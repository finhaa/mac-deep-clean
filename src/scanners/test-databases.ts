import type { CleanResult, ScanResult } from '../types.js';
import { asInvokingUser, run, shellQuote } from '../utils/exec.js';
import { addFailure } from '../utils/removal.js';
import { BaseScanner } from './base-scanner.js';

const PREFIX = 'postgres:';
const MIN_SIZE = 1024 * 1024;

/** A database whose name has `test` as a word: parse_test_lead, api_x_test, my-app-test. */
export const TEST_DB = /(^|[_-])test([_-]|$)/i;

const LIST_SQL =
  'select datname, pg_database_size(datname) from pg_database where not datistemplate';

/** `name|bytes` lines from psql -At into the test databases worth offering. */
export function testDatabases(psqlOutput: string): Array<{ name: string; size: number }> {
  return psqlOutput.split('\n').flatMap((line) => {
    const cut = line.lastIndexOf('|');
    const name = line.slice(0, cut);
    const size = Number(line.slice(cut + 1));
    if (cut <= 0 || !TEST_DB.test(name) || !Number.isFinite(size) || size < MIN_SIZE) return [];
    return [{ name, size }];
  });
}

export class TestDatabasesScanner extends BaseScanner {
  readonly name = 'Local Test Databases';
  readonly category = 'test-databases';
  readonly description =
    'Postgres databases on this Mac named like test runs left them (parse_test_x, api_x_test)';
  readonly risk = 'risky' as const;

  async scan(): Promise<ScanResult[]> {
    const { stdout, code } = await run(
      asInvokingUser(`psql -X -At -d postgres -c ${shellQuote(LIST_SQL)}`),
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
      description: `dropdb ${db.name} on the local server; refused while a client is connected`,
    }));
  }

  override async clean(results: ScanResult[], dryRun = false): Promise<CleanResult> {
    const result: CleanResult = { freed: 0, errors: [] };
    for (const r of results) {
      const name = r.path.slice(PREFIX.length);
      if (!r.path.startsWith(PREFIX) || !TEST_DB.test(name) || name.startsWith('-')) {
        addFailure(result, r.path, new Error('not a test database'));
        continue;
      }
      if (!dryRun) {
        const { code, stderr } = await run(asInvokingUser(`dropdb ${shellQuote(name)}`), {
          timeout: 60_000,
        });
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
