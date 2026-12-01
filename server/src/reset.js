// Start over: forget every device and all history, so PAIR_SECRET can set up a first device again.
//   docker compose exec clipcloud node src/reset.js --yes
import { openDb } from './db.js';

if (!process.argv.includes('--yes')) {
    console.error('This deletes every device and all history on this server. Run again with --yes to confirm.');
    process.exit(2);
}
const db = openDb(process.env.DATA_DIR || './data');
db.reset();
db.close();
console.log('Done. Restart the server (docker compose restart clipcloud), then set up a first device with the pairing secret.');
