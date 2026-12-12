import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'fs';
import { dirname } from 'path';
import { logError } from './error-log.js';

export const DB_PATH = process.env.DB_PATH ?? 'bot.db';

mkdirSync(dirname(DB_PATH), { recursive: true });

export const db = new DatabaseSync(DB_PATH);

// WAL: readers (/stats, backups) don't block the writer.
// busy_timeout: wait instead of failing while a backup holds a lock.
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
`);

// Each entry upgrades the schema by one version (PRAGMA user_version).
// Append new migrations; never edit ones that have already shipped.
const MIGRATIONS = [
  `
  CREATE TABLE users (
    id             INTEGER PRIMARY KEY,   -- Telegram user id
    username       TEXT,
    first_name     TEXT,
    language_code  TEXT,
    created_at     INTEGER NOT NULL,      -- unix ms
    last_seen_at   INTEGER NOT NULL,
    download_count INTEGER NOT NULL DEFAULT 0,
    blocked_bot    INTEGER NOT NULL DEFAULT 0,
    referred_by    INTEGER,
    premium_until  INTEGER
  );

  CREATE TABLE downloads (
    id           INTEGER PRIMARY KEY,
    user_id      INTEGER NOT NULL REFERENCES users(id),
    url          TEXT NOT NULL,
    platform     TEXT NOT NULL,           -- youtube / tiktok / instagram / x / <hostname>
    video_id     TEXT,                    -- info.id from yt-dlp
    type         TEXT NOT NULL,           -- info (link lookup, before quality choice) / video / audio
    quality      TEXT,                    -- 720p / best / ...; NULL for audio and info
    status       TEXT NOT NULL,           -- ok / error / rejected (too long, too large)
    error        TEXT,
    file_size    INTEGER,
    from_cache   INTEGER NOT NULL DEFAULT 0,
    duration_ms  INTEGER,
    created_at   INTEGER NOT NULL
  );
  CREATE INDEX downloads_created_at ON downloads(created_at);
  CREATE INDEX downloads_user ON downloads(user_id);

  CREATE TABLE payments (
    id                 INTEGER PRIMARY KEY,
    user_id            INTEGER NOT NULL REFERENCES users(id),
    kind               TEXT NOT NULL,     -- donation / subscription
    amount_stars       INTEGER NOT NULL,
    telegram_charge_id TEXT NOT NULL UNIQUE,
    payload            TEXT,
    created_at         INTEGER NOT NULL
  );
  CREATE INDEX payments_created_at ON payments(created_at);
  `,
  // v2: Telegram file_id cache — resend a file someone already downloaded
  // instead of downloading it again.
  `
  CREATE TABLE file_cache (
    key            TEXT PRIMARY KEY,      -- platform:video_id:type:quality, e.g. youtube:jNQXAC9IVRw:video:720p
    file_id        TEXT NOT NULL,
    file_unique_id TEXT,
    file_size      INTEGER,
    bitrate_kbps   INTEGER,               -- audio only, for the caption
    title          TEXT,
    hits           INTEGER NOT NULL DEFAULT 0,
    created_at     INTEGER NOT NULL,
    last_hit_at    INTEGER
  );
  `,
  // v3: quality-selection cards. Each card's buttons carry its token, so a user
  // can have several open cards, and they survive a restart / deploy.
  `
  CREATE TABLE quality_cards (
    token      TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL,
    data       TEXT NOT NULL,             -- JSON: videos, qualities, thumbnail, size estimates, cached options
    created_at INTEGER NOT NULL
  );
  CREATE INDEX quality_cards_created_at ON quality_cards(created_at);
  `,
];

function migrate() {
  const { user_version: current } = db.prepare('PRAGMA user_version').get();
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
      console.log(`[db] migrated to version ${v + 1}`);
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}

migrate();
console.log('[db] opened', DB_PATH);

// Stats are secondary: a failed write (disk full, locked file) must never
// break a download, so every tracking call logs and swallows its error.
function safe(fn) {
  return (...args) => {
    try {
      return fn(...args);
    } catch (err) {
      console.error('[db]', err);
      logError('база: запись статистики не прошла (скачивание не затронуто)', err);
      return undefined;
    }
  };
}

const upsertUserStmt = db.prepare(`
  INSERT INTO users (id, username, first_name, language_code, created_at, last_seen_at)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    username      = excluded.username,
    first_name    = excluded.first_name,
    language_code = excluded.language_code,
    last_seen_at  = excluded.last_seen_at,
    blocked_bot   = 0
`);

export const touchUser = safe((from) => {
  const now = Date.now();
  upsertUserStmt.run(
    from.id,
    from.username ?? null,
    from.first_name ?? null,
    from.language_code ?? null,
    now,
    now,
  );
});

const markBlockedStmt = db.prepare('UPDATE users SET blocked_bot = 1 WHERE id = ?');

export const markBlocked = safe((userId) => {
  markBlockedStmt.run(userId);
});

const addDownloadsStmt = db.prepare(`
  UPDATE users SET download_count = download_count + ? WHERE id = ?
  RETURNING download_count
`);

// Returns the user's new total of successful downloads, or undefined on failure.
export const addDownloads = safe((userId, n) => {
  return addDownloadsStmt.get(n, userId)?.download_count;
});

const insertDownloadStmt = db.prepare(`
  INSERT INTO downloads
    (user_id, url, platform, video_id, type, quality, status, error, file_size, from_cache, duration_ms, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

export const recordDownload = safe(({
  userId, url, platform, videoId = null, type, quality = null,
  status, error = null, fileSize = null, fromCache = false, durationMs = null,
}) => {
  insertDownloadStmt.run(
    userId, url, platform, videoId, type, quality,
    status, error, fileSize, fromCache ? 1 : 0, durationMs, Date.now(),
  );
});

const insertPaymentStmt = db.prepare(`
  INSERT OR IGNORE INTO payments (user_id, kind, amount_stars, telegram_charge_id, payload, created_at)
  VALUES (?, ?, ?, ?, ?, ?)
`);

export const recordPayment = safe(({ userId, kind, amountStars, chargeId, payload = null }) => {
  insertPaymentStmt.run(userId, kind, amountStars, chargeId, payload, Date.now());
});

// Only the file_id lives here; the file itself is stored on Telegram's servers
// (our local Bot API just relays the upload). A file_id belongs to the bot, not
// to the token or the Bot API server: a regenerated token or switching back to
// api.telegram.org keeps it valid. If one ever stops working, processMedia
// drops the entry and downloads again, so the cache heals itself.
const getCachedFileStmt = db.prepare('SELECT * FROM file_cache WHERE key = ?');

export const getCachedFile = safe((key) => getCachedFileStmt.get(key));

const saveCachedFileStmt = db.prepare(`
  INSERT INTO file_cache (key, file_id, file_unique_id, file_size, bitrate_kbps, title, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET
    file_id        = excluded.file_id,
    file_unique_id = excluded.file_unique_id,
    file_size      = excluded.file_size,
    bitrate_kbps   = excluded.bitrate_kbps,
    title          = excluded.title
`);

export const saveCachedFile = safe(({ key, fileId, fileUniqueId = null, fileSize = null, bitrateKbps = null, title = null }) => {
  saveCachedFileStmt.run(key, fileId, fileUniqueId, fileSize, bitrateKbps, title, Date.now());
});

const hitCachedFileStmt = db.prepare('UPDATE file_cache SET hits = hits + 1, last_hit_at = ? WHERE key = ?');

export const hitCachedFile = safe((key) => {
  hitCachedFileStmt.run(Date.now(), key);
});

const deleteCachedFileStmt = db.prepare('DELETE FROM file_cache WHERE key = ?');

export const deleteCachedFile = safe((key) => {
  deleteCachedFileStmt.run(key);
});

// Cards nobody clicked within a day are dropped. A card is ~1 KB (a playlist
// up to a few dozen KB), so the table stays tiny.
const CARD_TTL_MS = 24 * 60 * 60 * 1000;

const saveCardStmt = db.prepare('INSERT INTO quality_cards (token, user_id, data, created_at) VALUES (?, ?, ?, ?)');
const pruneCardsStmt = db.prepare('DELETE FROM quality_cards WHERE created_at < ?');

export const saveCard = safe((token, userId, data) => {
  const now = Date.now();
  pruneCardsStmt.run(now - CARD_TTL_MS);
  saveCardStmt.run(token, userId, JSON.stringify(data), now);
  return true;
});

// Only the card's owner can use it.
const getCardStmt = db.prepare('SELECT data FROM quality_cards WHERE token = ? AND user_id = ? AND created_at >= ?');

export const getCard = safe((token, userId) => {
  const row = getCardStmt.get(token, userId, Date.now() - CARD_TTL_MS);
  return row ? JSON.parse(row.data) : undefined;
});

const deleteCardStmt = db.prepare('DELETE FROM quality_cards WHERE token = ?');

export const deleteCard = safe((token) => {
  deleteCardStmt.run(token);
});
