import { openDatabase, config } from '../server/config.js';
import { mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// 3.7 Backup: a scheduled snapshot of the data tier. VACUUM INTO writes a consistent copy
// while the server holds the database open, so it is safe to run against a live file.
const here = dirname(fileURLToPath(import.meta.url));
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const target = join(here, '..', 'data', 'backups', `dashboard-${stamp}.sqlite`);

mkdirSync(dirname(target), { recursive: true });
const db = openDatabase();
db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
db.close();
console.log(`Backup written to ${target}`);
console.log('To restore: stop the server, copy this file over data/dashboard.sqlite, start again.');
console.log('Restore should be tested before it is needed (3.7).');
