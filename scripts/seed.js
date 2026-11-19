import { openDatabase, config } from '../server/config.js';
import { seed } from '../server/seed.js';

const db = openDatabase();
const result = seed(db);
db.close();

if (!result.seeded) {
  console.log(`Nothing seeded: ${result.reason}. The database at ${config.dbFile} already has accounts.`);
} else {
  console.log(`Seeded demonstration data into ${config.dbFile}`);
  console.log(`${result.alertsRaised} alert(s) were raised by the rules on the current semester.\n`);
  console.log('Sign in with any of these demonstration accounts:');
  for (const account of result.accounts) {
    console.log(`  ${account.role.padEnd(14)} ${account.username.padEnd(16)} ${account.password}`);
  }
  console.log('\nThese are fake accounts over fake records (design 3.13). Change or remove them before any real deployment.');
}
