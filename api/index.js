import { copyFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, migrate } from '../server/config.js';
import { seed } from '../server/seed.js';
import { createServer } from '../server/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const snapshot = join(here, '..', 'deploy', 'db-snapshot.sqlite');
const dbFile = process.env.DASHBOARD_DB ?? '/tmp/dashboard.sqlite';

// A Vercel instance gets a read-only bundle and a writable /tmp, so the register shipped in
// deploy/db-snapshot.sqlite is copied there on cold start. Writes land in the copy and are
// lost when the instance is recycled; re-run `npm run snapshot` and deploy to change them.
if (existsSync(snapshot)) copyFileSync(snapshot, dbFile);

const db = openDatabase(dbFile);
migrate(db);
if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0) seed(db);

const server = createServer(db);

export default function handler(req, res) {
  server.emit('request', req, res);
}
