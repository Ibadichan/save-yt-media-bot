// Live error log in Telegram: every error the bot hits goes to a log chat
// (ERROR_LOG_CHAT_ID, a group the bot is in; falls back to the admins' DMs), so
// we see breakage as it happens instead of hearing about it from users.
//
// Entries are batched for a few seconds: a playlist can fail dozens of videos in
// a row (2026-12-10: 52 in one run), and a message per error would get the bot
// itself rate-limited by Telegram (429) — also for users' downloads. A group
// takes at most 20 messages a minute from a bot; one per 5 s stays under that.
//
// A module-level singleton so db.js can log too; entries logged before the bot
// is ready (setErrorLogSender) wait in the queue.
import { errorKind, errorReason, getPlatform } from './utils.js';

const BATCH_DELAY_MS = 5_000;
const MAX_ENTRIES = 15; // keeps a batch well under Telegram's 4096 chars
// Outside production no sender is ever set: don't let the queue grow forever.
const MAX_PENDING = 200;

const COOKIES_DEAD = /cookies are no longer valid/;

let send = null;
let pending = [];
let timer = null;
let youtubeBlockedSince = null; // first bot-check error since YouTube last let us through

function formatSpan(ms) {
  const min = Math.max(1, Math.round(ms / 60_000));
  return min < 60 ? `${min} мин` : `${Math.floor(min / 60)} ч ${min % 60} мин`;
}

// First line of the message plus where it was thrown: enough to find it in the
// code without the whole stack.
function describe(err) {
  if (err?.error_code) return `telegram ${err.error_code}: ${err.description ?? ''}`;
  const message = String(err?.message ?? err).split('\n')[0];
  const at = err?.stack?.split('\n').find((l) => l.trim().startsWith('at '))?.trim()
    .replace(/(file:\/\/)?\/[^\s()]*\//g, ''); // "file:///app/index.js:12:3" -> "index.js:12:3"
  return at ? `${message}\n${at}` : message;
}

function flush() {
  timer = null;
  if (!send) return;
  const entries = pending;
  pending = [];
  const more = entries.length - MAX_ENTRIES;
  send([...entries.slice(0, MAX_ENTRIES), ...(more > 0 ? [`…и ещё ${more}`] : [])].join('\n\n'));
}

function queue(entry) {
  if (pending.length >= MAX_PENDING) pending.shift();
  pending.push(entry.slice(0, 1000));
}

function push(entry) {
  queue(entry);
  if (send) timer ??= setTimeout(flush, BATCH_DELAY_MS);
}

export function setErrorLogSender(fn) {
  send = fn;
  if (pending.length) timer ??= setTimeout(flush, BATCH_DELAY_MS);
}

// A failed link lookup or download. stage: info / video / audio;
// user: "@name" or the numeric id.
export function logDownloadError(error, { user, url, stage }) {
  let reason = errorReason(error);
  if (errorKind(error) === 'youtube_blocked') {
    youtubeBlockedSince ??= Date.now();
    reason += COOKIES_DEAD.test(error.stderr ?? '')
      ? ' · 🍪 куки умерли → экспорт (README)'
      : ' · 🌐 куки ок → блок IP WARP, проходит сам';
  }
  push(`❌ ${getPlatform(url)} · ${stage} · ${user}\n${reason}\n${url}`);
}

// Anything else that went wrong. level: 'error' for failures nobody handled,
// 'warn' for ones the bot already recovered from (fallbacks, cleanup).
export function logError(where, err, { level = 'error' } = {}) {
  push(`${level === 'warn' ? '⚠️' : '🔥'} ${where}\n${describe(err)}`);
}

// Sent right away, not batched: startup, crash.
export function logNow(text) {
  if (send) send(text);
  else queue(text);
}

// A YouTube request that actually reached YouTube (not a cache hit) went through.
export function logYoutubeOk() {
  if (youtubeBlockedSince === null) return;
  push(`✅ YouTube снова пускает бота (первая «Sign in to confirm» была ~${formatSpan(Date.now() - youtubeBlockedSince)} назад).`);
  youtubeBlockedSince = null;
}

// The process is about to die: sent right away, the caller waits a moment before exiting.
export function logCrash(err) {
  logNow(`💥 Процесс упал, Docker перезапустит\n${describe(err)}`);
}
