import { statSync } from 'fs';
import { db, DB_PATH } from './db.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function escapeHtml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function pct(part, total) {
  if (!total) return '—';
  return `${Math.round((part / total) * 1000) / 10}%`;
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function formatDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function userStats(now) {
  return db.prepare(`
    SELECT
      COUNT(*)                     AS total,
      SUM(created_at   >= ?)       AS new_1d,
      SUM(created_at   >= ?)       AS new_7d,
      SUM(created_at   >= ?)       AS new_30d,
      SUM(last_seen_at >= ?)       AS dau,
      SUM(last_seen_at >= ?)       AS wau,
      SUM(last_seen_at >= ?)       AS mau,
      SUM(blocked_bot)             AS blocked,
      MIN(created_at)              AS since
    FROM users
  `).get(
    now - DAY, now - 7 * DAY, now - 30 * DAY,
    now - DAY, now - 7 * DAY, now - 30 * DAY,
  );
}

// Of the users who first showed up at least 7 days ago, how many were seen
// again 7+ days after their first visit.
function retention(now) {
  return db.prepare(`
    SELECT
      COUNT(*)                                AS cohort,
      SUM(last_seen_at >= created_at + ?)     AS returned
    FROM users
    WHERE created_at <= ?
  `).get(7 * DAY, now - 7 * DAY);
}

function downloadCounts(since) {
  const rows = db.prepare(`
    SELECT type, status, from_cache, COUNT(*) AS n
    FROM downloads
    WHERE created_at >= ?
    GROUP BY type, status, from_cache
  `).all(since);

  const c = { links: 0, linkErrors: 0, ok: 0, cached: 0, errors: 0, rejected: 0, video: 0, audio: 0 };
  for (const { type, status, from_cache, n } of rows) {
    if (type === 'info') {
      c.links += n;
      if (status === 'error') c.linkErrors += n;
      continue;
    }
    if (status === 'ok') {
      c.ok += n;
      if (from_cache) c.cached += n;
      if (type === 'video') c.video += n;
      if (type === 'audio') c.audio += n;
    } else if (status === 'error') {
      c.errors += n;
    } else if (status === 'rejected') {
      c.rejected += n;
    }
  }
  return c;
}

function topBy(column, since, limit) {
  return db.prepare(`
    SELECT ${column} AS key, COUNT(*) AS n
    FROM downloads
    WHERE created_at >= ? AND status = 'ok' AND type IN ('video', 'audio')
    GROUP BY key
    ORDER BY n DESC
    LIMIT ?
  `).all(since, limit);
}

// Per platform: links sent, links that failed before the quality choice,
// files delivered. Counting links (not just successes) shows demand for
// platforms that currently fail, e.g. Instagram without cookies.
function platformStats(since, limit) {
  return db.prepare(`
    SELECT
      platform,
      SUM(type = 'info')                                  AS links,
      SUM(type = 'info' AND status = 'error')             AS link_errors,
      SUM(type IN ('video', 'audio') AND status = 'ok')   AS ok
    FROM downloads
    WHERE created_at >= ?
    GROUP BY platform
    ORDER BY links DESC, ok DESC
    LIMIT ?
  `).all(since, limit);
}

function topLanguages(limit) {
  return db.prepare(`
    SELECT COALESCE(language_code, '?') AS key, COUNT(*) AS n
    FROM users
    GROUP BY key
    ORDER BY n DESC
    LIMIT ?
  `).all(limit);
}

// How many successful downloads one user makes in one (UTC) day, bucketed:
// the basis for a free-tier daily limit. Unit is a "user-day" pair.
function perUserDay(since) {
  return db.prepare(`
    WITH per AS (
      SELECT user_id, date(created_at / 1000, 'unixepoch') AS day, COUNT(*) AS n
      FROM downloads
      WHERE created_at >= ? AND status = 'ok' AND type IN ('video', 'audio')
      GROUP BY user_id, day
    )
    SELECT
      COUNT(*)                  AS total,
      SUM(n = 1)                AS b1,
      SUM(n BETWEEN 2 AND 5)    AS b2_5,
      SUM(n BETWEEN 6 AND 10)   AS b6_10,
      SUM(n > 10)               AS b11,
      MAX(n)                    AS max
    FROM per
  `).get(since);
}

function topErrors(since, limit) {
  return db.prepare(`
    SELECT error, COUNT(*) AS n
    FROM downloads
    WHERE created_at >= ? AND status = 'error'
    GROUP BY error
    ORDER BY n DESC
    LIMIT ?
  `).all(since, limit);
}

function starsStats(now) {
  return db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN created_at >= ? THEN amount_stars END), 0) AS stars_1d,
      COALESCE(SUM(CASE WHEN created_at >= ? THEN amount_stars END), 0) AS stars_7d,
      COALESCE(SUM(amount_stars), 0)                                    AS stars_all,
      COUNT(*)                                                          AS payments,
      COUNT(DISTINCT user_id)                                           AS payers
    FROM payments
  `).get(now - DAY, now - 7 * DAY);
}

function joinTop(rows) {
  return rows.map(({ key, n }) => `${escapeHtml(key ?? '—')} ${n}`).join(' · ') || '—';
}

function joinTopPct(rows, total) {
  return rows.map(({ key, n }) => `${escapeHtml(key)} ${pct(n, total)}`).join(' · ') || '—';
}

function bucket(n, total) {
  return `${n ?? 0} (${pct(n ?? 0, total)})`;
}

export function buildStatsText(now = Date.now()) {
  const u = userStats(now);
  const r = retention(now);
  const d1 = downloadCounts(now - DAY);
  const d7 = downloadCounts(now - 7 * DAY);
  const platforms = platformStats(now - 7 * DAY, 8);
  const languages = topLanguages(8);
  const pud = perUserDay(now - 7 * DAY);
  const qualities = topBy(`CASE WHEN type = 'audio' THEN 'audio' ELSE COALESCE(quality, 'best') END`, now - 7 * DAY, 8);
  const errors = topErrors(now - 7 * DAY, 5);
  const s = starsStats(now);
  const cache = db.prepare('SELECT COUNT(*) AS files, COALESCE(SUM(hits), 0) AS hits FROM file_cache').get();

  let dbSize = null;
  try { dbSize = statSync(DB_PATH).size; } catch {}

  const lines = [
    '📊 <b>Статистика</b>',
    u.since ? `<i>Данные с ${formatDate(u.since)}</i>` : '<i>Данных пока нет</i>',
    '',
    `👥 <b>Пользователи:</b> ${u.total}`,
    `Новые: 24ч ${u.new_1d ?? 0} · 7д ${u.new_7d ?? 0} · 30д ${u.new_30d ?? 0}`,
    `Активные: DAU ${u.dau ?? 0} · WAU ${u.wau ?? 0} · MAU ${u.mau ?? 0}`,
    `Вернулись через 7+ дней: ${pct(r.returned ?? 0, r.cohort)} (из ${r.cohort})`,
    `Заблокировали бота: ${u.blocked ?? 0}`,
    '',
    '<b>24ч / 7д</b>',
    `🔗 Ссылок: ${d1.links} / ${d7.links}, из них ошибок до выбора качества: ${d1.linkErrors} / ${d7.linkErrors}`,
    `⬇️ Скачано: ${d1.ok} / ${d7.ok} (видео ${d7.video}, аудио ${d7.audio} за 7д)`,
    `⚡ Из кэша: ${d1.cached} (${pct(d1.cached, d1.ok)}) / ${d7.cached} (${pct(d7.cached, d7.ok)}) · файлов в кэше ${cache.files}`,
    `❌ Ошибки скачивания: ${d1.errors} (${pct(d1.errors, d1.ok + d1.errors)}) / ${d7.errors} (${pct(d7.errors, d7.ok + d7.errors)})`,
    `🚫 Отклонено (длина/размер): ${d1.rejected} / ${d7.rejected}`,
    '',
    '<b>Платформы (7д):</b> ссылок / ошибок до выбора качества / скачано',
    ...(platforms.length
      ? platforms.map((p) => `• ${escapeHtml(p.platform)}: ${p.links} / ${p.link_errors} / ${p.ok}`)
      : ['—']),
    `<b>Качество (7д):</b> ${joinTop(qualities)}`,
    '',
    '<b>Скачиваний у человека за день (7д):</b>',
    pud.total
      ? `1 — ${bucket(pud.b1, pud.total)} · 2–5 — ${bucket(pud.b2_5, pud.total)} · 6–10 — ${bucket(pud.b6_10, pud.total)} · 11+ — ${bucket(pud.b11, pud.total)}, макс ${pud.max}`
      : '—',
    `<i>доля пар «человек + день» (по UTC), всего ${pud.total}</i>`,
    '',
    `🌐 <b>Языки:</b> ${joinTopPct(languages, u.total)}`,
    '',
    '<b>Топ ошибок (7д):</b>',
    ...(errors.length
      ? errors.map(({ error, n }) => `• ${n} — ${escapeHtml((error ?? '—').slice(0, 100))}`)
      : ['—']),
    '',
    `⭐ <b>Stars:</b> 24ч ${s.stars_1d} · 7д ${s.stars_7d} · всего ${s.stars_all}`,
    `Платящих: ${s.payers} (платежей ${s.payments})`,
  ];

  if (dbSize !== null) lines.push('', `<i>База: ${formatBytes(dbSize)}</i>`);

  return lines.join('\n');
}
