import { openDatabase, migrate, config } from '../server/config.js';
import { seed } from '../server/seed.js';
import { start } from '../server/index.js';

const db = openDatabase();
migrate(db);

if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0) {
  console.log('No accounts found - loading the demonstration data set.');
  const result = seed(db);
  for (const account of result.accounts ?? []) {
    console.log(`  ${String(account.role).padEnd(14)} ${String(account.username).padEnd(16)} ${account.password}`);
  }
}

const { port, url } = await start({ db });

console.log(`\nStudent Academic Analytics Dashboard is running at ${url}`);
console.log(`Database: ${config.dbFile}`);
console.log('Press Ctrl+C to stop.');

process.on('SIGINT', () => {
  console.log('\nStopping.');
  process.exit(0);
});
