import { openDatabase, migrate } from '../server/config.js';
import { seed } from '../server/seed.js';
import { createServer } from '../server/index.js';

// A Vercel instance gets a read-only copy of the project and a writable /tmp, so the hosted
// demo builds its database there and fills it from the invented seed set in server/seed.js.
// Nothing here reads data/dashboard.sqlite; that file is not part of the deployment.
const dbFile = process.env.DASHBOARD_DB ?? '/tmp/dashboard.sqlite';

const db = openDatabase(dbFile);
migrate(db);
if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0) seed(db);

const server = createServer(db);

export default function handler(req, res) {
  server.emit('request', req, res);
}
