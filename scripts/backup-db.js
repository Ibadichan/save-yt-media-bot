// Consistent snapshot of the bot's SQLite database, safe while the bot is writing.
// Run inside the bot container from host cron:
//   docker exec tiktok-zoomer-ok-bot node scripts/backup-db.js
// Keeps the newest BACKUP_KEEP (default 7) copies in BACKUP_DIR
// (default: <dir of DB_PATH>/backups).
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync, unlinkSync, statSync } from 'fs';
import { dirname, join } from 'path';

const DB_PATH = process.env.DB_PATH ?? 'bot.db';
const BACKUP_DIR = process.env.BACKUP_DIR ?? join(dirname(DB_PATH), 'backups');
const KEEP = Number(process.env.BACKUP_KEEP ?? 7);

mkdirSync(BACKUP_DIR, { recursive: true });

// 2026-12-09T04-00-00 — sorts chronologically as a string.
const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
const target = join(BACKUP_DIR, `bot-${stamp}.db`);

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA busy_timeout = 10000');
db.prepare('VACUUM INTO ?').run(target);
db.close();

console.log(`${new Date().toISOString()} backup ${target} (${statSync(target).size} bytes)`);

const backups = readdirSync(BACKUP_DIR)
  .filter((f) => /^bot-.*\.db$/.test(f))
  .sort();
for (const old of backups.slice(0, Math.max(0, backups.length - KEEP))) {
  unlinkSync(join(BACKUP_DIR, old));
  console.log(`removed ${old}`);
}
