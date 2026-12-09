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
    SELECT type, status, COUNT(*) AS n
    FROM downloads
    WHERE created_at >= ?
    GROUP BY type, status
  `).all(since);

  const c = { links: 0, linkErrors: 0, ok: 0, errors: 0, rejected: 0, video: 0, audio: 0 };
  for (const { type, status, n } of rows) {
    if (type === 'info') {
      c.links += n;
      if (status === 'error') c.linkErrors += n;
      continue;
    }
    if (status === 'ok') {
      c.ok += n;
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

export function buildStatsText(now = Date.now()) {
  const u = userStats(now);
  const r = retention(now);
  const d1 = downloadCounts(now - DAY);
  const d7 = downloadCounts(now - 7 * DAY);
  const platforms = topBy('platform', now - 7 * DAY, 8);
  const qualities = topBy(`CASE WHEN type = 'audio' THEN 'audio' ELSE COALESCE(quality, 'best') END`, now - 7 * DAY, 8);
  const errors = topErrors(now - 7 * DAY, 5);
  const s = starsStats(now);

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
    `❌ Ошибки скачивания: ${d1.errors} (${pct(d1.errors, d1.ok + d1.errors)}) / ${d7.errors} (${pct(d7.errors, d7.ok + d7.errors)})`,
    `🚫 Отклонено (длина/размер): ${d1.rejected} / ${d7.rejected}`,
    '',
    `<b>Платформы (7д):</b> ${joinTop(platforms)}`,
    `<b>Качество (7д):</b> ${joinTop(qualities)}`,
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
