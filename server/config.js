import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

export const paths = {
  root: join(here, '..'),
  public: join(here, '..', 'public'),
  data: join(here, '..', 'data'),
  schema: join(here, 'schema.sql')
};

export const config = {
  port: Number(process.env.PORT ?? 3000),
  host: process.env.HOST ?? '127.0.0.1',
  dbFile: process.env.DASHBOARD_DB ?? join(paths.data, 'dashboard.sqlite'),
  sessionTtlMs: 8 * 60 * 60 * 1000,
  cookieName: 'saad_session',
  // 3.13: HTTPS belongs to the deployment. This marks the cookie Secure when the app is
  // fronted by TLS, and leaves it usable on http://localhost for development.
  secureCookies: process.env.SECURE_COOKIES === 'true'
};

export function openDatabase(file = config.dbFile) {
  if (file !== ':memory:' && !existsSync(dirname(file))) {
    mkdirSync(dirname(file), { recursive: true });
  }
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

export function migrate(db) {
  db.exec(readFileSync(paths.schema, 'utf8'));
}
