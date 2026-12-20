/**
 * Migration safety linter (Task G).
 *
 * Enforces deterministic numbering, blocks destructive DDL patterns without explicit opt-in,
 * and checks HarbourOS DB hardening invariants on migrations >= 023:
 * - No `NO FORCE ROW LEVEL SECURITY`
 * - No `OWNER TO harbour_platform`
 * - No `DISABLE TRIGGER`
 * - No unguarded `DROP TABLE` / `DROP COLUMN` / `TRUNCATE`
 * - Every `CREATE TABLE` containing a `tenant_id` column in migrations >= 023 must enable
 *   and FORCE ROW LEVEL SECURITY in the same file.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const MIG_DIR = path.resolve('db/migrations');
const files = readdirSync(MIG_DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort();

let failures = 0;

function fail(file: string, msg: string): void {
  failures += 1;
  console.error(`[check-migrations] FAIL ${file}: ${msg}`);
}

function stripSqlComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n');
}

if (files.length === 0) {
  fail(MIG_DIR, 'no SQL migrations found');
}

let expectedNum = 1;
for (const file of files) {
  const m = file.match(/^(\d{3})_[a-z0-9_]+\.sql$/);
  if (!m) {
    fail(file, 'filename must match NNN_snake_case.sql');
    continue;
  }
  const num = Number(m[1]);
  if (num !== expectedNum) {
    fail(file, `expected migration number ${String(expectedNum).padStart(3, '0')}, found ${m[1]}`);
  }
  expectedNum = num + 1;

  const raw = readFileSync(path.join(MIG_DIR, file), 'utf8');
  if (raw.trim().length === 0) {
    fail(file, 'migration file is empty');
    continue;
  }
  const clean = stripSqlComments(raw);

  // Guard destructive statements (skip comments & allow inside DO $$ error-raising checks? Check raw SQL statements only)
  if (num >= 23) {
    if (/\bNO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(clean)) {
      fail(file, 'migrations >= 023 must NEVER disable FORCE ROW LEVEL SECURITY');
    }
    if (/\bOWNER\s+TO\s+harbour_platform\b/i.test(clean)) {
      fail(file, 'migrations >= 023 must NEVER transfer ownership to harbour_platform (use harbour_owner)');
    }
    if (/\bDISABLE\s+TRIGGER\b/i.test(clean)) {
      fail(file, 'migrations >= 023 must NEVER execute DISABLE TRIGGER');
    }
    if (/\bDROP\s+TABLE\b/i.test(clean) && !raw.includes('allow-destructive-migration')) {
      fail(file, 'unguarded DROP TABLE blocked (add explicit review marker only if approved)');
    }
    if (/\bDROP\s+COLUMN\b/i.test(clean) && !raw.includes('allow-destructive-migration')) {
      fail(file, 'unguarded DROP COLUMN blocked');
    }
    if (/(?:^|;)\s*TRUNCATE\s+(?:TABLE\s+)?[a-z0-9_."]+/im.test(clean) && !raw.includes('allow-destructive-migration')) {
      fail(file, 'unguarded TRUNCATE blocked');
    }

    // Every newly created tenant-scoped table in >= 023 must enable + FORCE RLS
    const createTableRegex = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z0-9_."]+)\s*\(([\s\S]*?)\);/gi;
    let match: RegExpExecArray | null;
    while ((match = createTableRegex.exec(clean)) !== null) {
      const tbl = match[1] ?? '';
      const body = match[2] ?? '';
      if (/\btenant_id\b/i.test(body)) {
        const escaped = tbl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (!new RegExp(`ALTER\\s+TABLE\\s+${escaped}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i').test(clean)) {
          fail(file, `tenant table ${tbl} missing ENABLE ROW LEVEL SECURITY`);
        }
        if (!new RegExp(`ALTER\\s+TABLE\\s+${escaped}\\s+FORCE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i').test(clean)) {
          fail(file, `tenant table ${tbl} missing FORCE ROW LEVEL SECURITY`);
        }
      }
    }
  }
}

if (files.length < 26) {
  fail(MIG_DIR, `expected at least 26 migrations (001..026), found ${files.length}`);
}

if (failures > 0) {
  console.error(`[check-migrations] ${failures} failure(s).`);
  process.exit(1);
}
console.log(`[check-migrations] PASS: ${files.length} migrations linted cleanly (${files[0]} .. ${files[files.length - 1]}).`);
