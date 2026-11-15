import { env } from 'cloudflare:test';

const migrationModules = import.meta.glob<string>(
  '../../migrations/*.sql',
  { query: '?raw', import: 'default', eager: true }
);

function parseSqlStatements(sql: string): string[] {
  const stripped = sql.replace(/--.*$/gm, '');
  return stripped
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** The migration number in a path such as "../../migrations/0003_add_x.sql". */
function migrationNumber(path: string): number {
  return parseInt(path.split('/').pop()!.slice(0, 4), 10);
}

/**
 * Applies the migrations in order, each one once, as `wrangler d1 migrations apply` does.
 * `upTo` stops after that migration number, to build the schema of an older release.
 */
export async function setupDatabase(options: { upTo?: number } = {}) {
  await env.D1.prepare('CREATE TABLE IF NOT EXISTS test_migrations (name TEXT PRIMARY KEY)').run();
  const applied = await env.D1.prepare('SELECT name FROM test_migrations').all<{ name: string }>();
  const done = new Set(applied.results.map((row) => row.name));

  // Sort migration files by name to apply in order
  const sortedEntries = Object.entries(migrationModules).sort(([a], [b]) =>
    a.localeCompare(b)
  );

  for (const [path, sql] of sortedEntries) {
    if (done.has(path)) continue;
    if (options.upTo !== undefined && migrationNumber(path) > options.upTo) continue;

    const statements = parseSqlStatements(sql as string);
    await env.D1.batch([
      ...statements.map((s) => env.D1.prepare(s)),
      env.D1.prepare('INSERT INTO test_migrations (name) VALUES (?)').bind(path),
    ]);
  }
}
