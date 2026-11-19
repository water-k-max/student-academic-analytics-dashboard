import { config } from '../server/config.js';
import { existsSync, renameSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Starts the console over from an empty database. The current file is moved aside with a
// timestamp rather than deleted, so a reset can be undone.
const here = dirname(fileURLToPath(import.meta.url));

if (!process.argv.includes('--yes')) {
  console.log('This empties the database. Re-run with --yes and the current file is kept as a timestamped copy.');
  process.exit(1);
}

if (existsSync(config.dbFile)) {
  const dir = join(here, '..', 'data', 'pre-reset');
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const moved = join(dir, `dashboard-${stamp}.sqlite`);
  renameSync(config.dbFile, moved);
  console.log(`Moved the current database to ${moved}`);
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(config.dbFile + suffix)) renameSync(config.dbFile + suffix, moved + suffix);
  }
}
console.log('The next start or seed begins from an empty schema.');
