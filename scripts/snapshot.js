import { openDatabase, config } from '../server/config.js';
import { mkdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// The hosted deployment has no persistent filesystem, so the register travels as this
// snapshot and every cold start restores it. Anything written after that is lost when the
// instance dies, so this file, not data/dashboard.sqlite, is what the public site serves.
const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, '..', 'deploy', 'db-snapshot.sqlite');

mkdirSync(dirname(target), { recursive: true });
const db = openDatabase();
db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);

const accounts = db.prepare(
  "SELECT role, COUNT(*) AS n FROM users GROUP BY role ORDER BY role").all();
const counts = ['students', 'courses', 'enrollments', 'grades', 'attendance']
  .map((t) => `${t}=${db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n}`);
db.close();

console.log(`Snapshot written to ${target} (${statSync(target).size} bytes)`);
console.log('Sign-in accounts:', accounts.map((a) => `${a.role}=${a.n}`).join(', ') || 'NONE');
console.log('Rows:', counts.join(', '));
console.log('Source:', config.dbFile);
console.log('Re-run after any change you want the public site to see, then deploy.');
