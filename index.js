import 'dotenv/config';

import { createReadStream, existsSync, copyFileSync } from 'fs';
import { unlink, stat, readdir } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomBytes } from 'crypto';
import { execFile, execSync } from 'child_process';
import { promisify } from 'util';
import { Bot, InputFile, InlineKeyboard, webhookCallback } from 'grammy';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import translations from './translations.js';
import { isYouTubeUrl, isYouTubePlaylist, extractVideoId, getPlatform, errorBrief, errorReason, errorKind } from './utils.js';
import { setErrorLogSender, logDownloadError, logError, logNow, logCrash, logYoutubeOk } from './error-log.js';
import {
  touchUser, markBlocked, addDownloads, recordDownload, recordPayment,
  getCachedFile, saveCachedFile, hitCachedFile, deleteCachedFile,
  saveCard, getCard, deleteCard,
} from './db.js';
import { buildStatsText } from './stats.js';

const execFileAsync = promisify(execFile);

const YTDLP_PATH = (() => {
  try { return execSync('which yt-dlp').toString().trim(); } catch { return 'yt-dlp'; }
})();
console.log('yt-dlp path:', YTDLP_PATH);

const FFMPEG_PATH = (() => {
  try { return execSync('which ffmpeg').toString().trim(); } catch { return 'ffmpeg'; }
})();
console.log('ffmpeg path:', FFMPEG_PATH);

const {
  TELEGRAM_TOKEN,
  TELEGRAM_WEBHOOK_URL,
  TELEGRAM_API_URL,
  BOT_USERNAME,
  BGUTIL_PROVIDER_URL,
  YTDLP_PROXY,
} = process.env;

const ADMIN_IDS = new Set(
  (process.env.ADMIN_ID ?? '').split(',').map((s) => s.trim()).filter(Boolean)
);
const isAdmin = (userId) => ADMIN_IDS.has(String(userId));

// Video only: audio of any length is fine. Empty = no limit. Set to 180 on
// 2026-12-12 (was 60, from the cloud Bot API days with its 50 MB cap): the real
// guard now is the 2 GB size check, this one just cuts off multi-hour streams
// whose size yt-dlp can't estimate before a long download.
const MAX_VIDEO_DURATION_SEC = process.env.MAX_VIDEO_DURATION_MIN
  ? Number(process.env.MAX_VIDEO_DURATION_MIN) * 60
  : null;
const MAX_VIDEO_DURATION_MIN = MAX_VIDEO_DURATION_SEC && Math.round(MAX_VIDEO_DURATION_SEC / 60);
const isTooLongForVideo = (duration) => Boolean(MAX_VIDEO_DURATION_SEC && duration && duration > MAX_VIDEO_DURATION_SEC);

const WALLETS = {
  BTC:        '1KgxUoCK87hPrLVDXYwpQzZqS6Mus7D6N8',
  ETH:        '0xb0db7cb3c18a02c969416d4ec06bdd703d1756f8',
  GRAM:       'UQBuvR1J5N6XOlA2tuQ0xMT1OgAp6XG0BAEuap3zNHhrb6ba',
  USDT_TRC20: 'TQze9DixKds37maVgmnuVENnUDT7UynaRy',
};

const DONATE_CARD = '5188 9402 9700 6058 (Daria Mafteuta)';
const DONATE_CARD_PMR = '9104 0122 2368 9523 (IVAN BADICEAN)';

// yt-dlp treats --cookies as a read-write cookie jar: it overwrites this file with
// whatever Set-Cookie headers it sees, which silently degrades an authenticated
// session into an anonymous one over time. Keep the deployed file as a read-only
// source of truth and let yt-dlp mutate a disposable copy instead.
const COOKIES_SOURCE_FILE = process.env.COOKIES_FILE ?? 'cookies.txt';
const COOKIES_FILE = join(tmpdir(), 'yt-dlp-cookies.txt');
if (existsSync(COOKIES_SOURCE_FILE)) {
  copyFileSync(COOKIES_SOURCE_FILE, COOKIES_FILE);
  console.log('Cookies loaded from', COOKIES_SOURCE_FILE, '->', COOKIES_FILE);
}

function buildYtdlpArgs(extraArgs = [], url = null) {
  // --force-ipv4: YouTube scores IPv6 per /64, so a noisy neighbour in the VPS
  // provider's shared range gets us flagged too.
  const args = ['--force-ipv4', '--no-check-certificates', '--js-runtimes', `node:${process.execPath}`, '--remote-components', 'ejs:github'];
  if (FFMPEG_PATH && FFMPEG_PATH !== 'ffmpeg') {
    args.push('--ffmpeg-location', FFMPEG_PATH);
  }
  if (existsSync(COOKIES_FILE)) {
    args.push('--cookies', COOKIES_FILE);
  }
  if (BGUTIL_PROVIDER_URL) {
    args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${BGUTIL_PROVIDER_URL}`);
  }
  // YTDLP_PROXY (Cloudflare WARP in production) works around YouTube blocking the
  // VPS's datacenter IP. Other platforms don't block it, so they go direct and
  // don't depend on the tunnel being up.
  if (YTDLP_PROXY && url && isYouTubeUrl(url)) {
    args.push('--proxy', YTDLP_PROXY);
  }
  return [...args, ...extraArgs];
}

async function getVideoInfo(url) {
  const args = buildYtdlpArgs(['--dump-json', '--no-playlist', url], url);
  const { stdout } = await execFileAsync(YTDLP_PATH, args, {
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30_000,
  });
  return JSON.parse(stdout);
}

async function getPlaylistInfo(playlistUrl) {
  const args = buildYtdlpArgs([
    '--flat-playlist',
    '--dump-single-json',
    '--no-warnings',
    playlistUrl,
  ], playlistUrl);
  const { stdout } = await execFileAsync(YTDLP_PATH, args, {
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000,
  });
  return JSON.parse(stdout);
}

function getQualityLabels(info) {
  const heights = [...new Set(
    (info.formats ?? [])
      .filter((f) => f.vcodec && f.vcodec !== 'none' && f.height)
      .map((f) => f.height)
  )];
  return heights
    .filter((h) => h >= 360)
    .sort((a, b) => a - b)
    .map((h) => `${h}p`);
}

function escapeHtml(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function formatDuration(seconds) {
  seconds = Math.floor(seconds);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

function formatFileSize(bytes) {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}

function hasAudioTrack(info) {
  return (info.formats ?? []).some(
    (f) => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none')
  );
}

const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB — Telegram local Bot API limit

// An hour-long 1080p video through WARP doesn't fit in 10 minutes. With ~3-5 MB/s
// through WARP (2026-12), a file at the 2 GB cap takes ~10 min, so 30 leaves room.
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;

function estimateVideoSize(info, qualityLabel) {
  const height = qualityLabel === 'best' ? Infinity : parseInt(qualityLabel);
  const formats = info.formats ?? [];
  const videoFormat = formats
    .filter(f => f.vcodec && f.vcodec !== 'none' && f.height && f.height <= height)
    .sort((a, b) => (b.height ?? 0) - (a.height ?? 0))[0];
  const audioFormat = formats
    .filter(f => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'))[0];
  const videoSize = videoFormat?.filesize ?? videoFormat?.filesize_approx ?? null;
  const audioSize = audioFormat?.filesize ?? audioFormat?.filesize_approx ?? null;
  if (videoSize === null && audioSize === null) return null;
  return (videoSize ?? 0) + (audioSize ?? 0);
}

// Telegram fetches photo URLs itself and only reliably accepts JPEG/PNG; yt-dlp's
// top pick is often WebP (i.ytimg.com/vi_webp/...), which Telegram rejects with
// "wrong type of the web page content". info.thumbnails is sorted worst-to-best.
//
// For YouTube, yt-dlp also lists sizes guessed from the URL pattern without
// checking them: maxresdefault.jpg / hq720.jpg are 404 for videos without an HD
// thumbnail, and Telegram fails with "failed to get HTTP URL content". So the
// best few are checked at once (HEAD, ~0.1-0.2 s) and the best one that exists
// wins. If none answers (a CDN that refuses HEAD), the best is used unchecked,
// as before; replyWithOptionalPhoto still falls back to text.
const THUMBNAIL_CANDIDATES = 4;

async function getBestThumbnailUrl(info) {
  const candidates = (info.thumbnails ?? [])
    .filter((t) => t.url && /\.(jpe?g|png)(\?|$)/i.test(t.url))
    .map((t) => t.url)
    .reverse()
    .slice(0, THUMBNAIL_CANDIDATES);
  const exists = await Promise.all(candidates.map((url) =>
    fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(3000) })
      .then((res) => res.ok, () => false)));
  return candidates[exists.indexOf(true)] ?? candidates[0] ?? info.thumbnail ?? null;
}

// A thumbnail is decoration: if Telegram can't use it, send the same message as text
// rather than failing the whole request.
async function replyWithOptionalPhoto(ctx, photoUrl, text, extra = {}) {
  if (photoUrl) {
    try {
      return await ctx.replyWithPhoto(photoUrl, { ...extra, caption: text });
    } catch (e) {
      console.error('Failed to send thumbnail, falling back to text:', e.description ?? e.message);
      logError('превью не отправилось, ответ без картинки', e, { level: 'warn' });
    }
  }
  return ctx.reply(text, extra);
}

async function cleanupTmpPrefix(dir, basename) {
  try {
    const files = await readdir(dir);
    await Promise.all(
      files.filter(f => f.startsWith(basename)).map(f => unlink(join(dir, f)).catch(() => {}))
    );
  } catch {}
}

async function downloadVideoAudio(url, qualityLabel) {
  const height = parseInt(qualityLabel);
  const dir = tmpdir();
  const basename = randomBytes(8).toString('hex');
  const prefix = join(dir, basename);
  const outputPath = `${prefix}.mp4`;

  const formatSelector = height
    ? [
        `bestvideo[height<=${height}][vcodec^=avc][ext=mp4]+bestaudio[ext=m4a]`,
        `bestvideo[height<=${height}][vcodec^=avc]+bestaudio[ext=m4a]`,
        `bestvideo[height<=${height}][vcodec^=avc]+bestaudio`,
        `bestvideo[height<=${height}]+bestaudio`,
        `best[height<=${height}]`,
        'best',
      ].join('/')
    : 'best';

  const args = buildYtdlpArgs([
    '-f', formatSelector,
    '--merge-output-format', 'mp4',
    '--embed-metadata',
    '--concurrent-fragments', '4',
    // Progress lines are never read but pile up in execFile's stdout buffer;
    // on long downloads they overflow maxBuffer and Node kills yt-dlp mid-download.
    '--no-progress',
    '-o', outputPath,
    '--no-playlist',
    url,
  ], url);

  try {
    await execFileAsync(YTDLP_PATH, args, { timeout: DOWNLOAD_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 });
  } catch (err) {
    await cleanupTmpPrefix(dir, basename);
    throw err;
  }

  // Re-encode VP9 → H.264 for macOS/Telegram compatibility
  try {
    const { stdout: probeOut } = await execFileAsync('ffprobe', [
      '-v', 'quiet', '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_name',
      '-of', 'json', outputPath,
    ]);
    const videoCodec = JSON.parse(probeOut).streams?.[0]?.codec_name;
    if (videoCodec === 'vp9') {
      const recodedPath = `${prefix}_h264.mp4`;
      await execFileAsync('ffmpeg', [
        '-i', outputPath,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
        '-c:a', 'copy',
        '-movflags', '+faststart',
        recodedPath,
      ]);
      await unlink(outputPath);
      await execFileAsync('mv', [recodedPath, outputPath]);
    }
  } catch {
    // ffprobe/re-encode failed — send original file as-is
  }

  return outputPath;
}

async function downloadAudioOnly(url) {
  const dir = tmpdir();
  const basename = randomBytes(8).toString('hex');
  const prefix = join(dir, basename);

  const args = buildYtdlpArgs([
    '-f', 'bestaudio[ext=m4a]/bestaudio',
    '-x',
    '--audio-format', 'mp3',
    '--embed-metadata',
    '-o', `${prefix}.%(ext)s`,
    '--print', 'after_move:%(abr)s',
    '--print', 'after_move:filepath',
    '--no-playlist',
    url,
  ], url);

  let stdout;
  try {
    ({ stdout } = await execFileAsync(YTDLP_PATH, args, { timeout: DOWNLOAD_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 }));
  } catch (err) {
    await cleanupTmpPrefix(dir, basename);
    throw err;
  }
  const lines = stdout.trim().split('\n').map((l) => l.trim()).filter(Boolean);
  const outputPath = lines.at(-1) || `${prefix}.mp3`;
  const abr = parseFloat(lines.at(-2)) || null;
  return { outputPath, abr };
}

const awaitingStarsMap = new Map(); // Map<userId, true>

// Plain-language text for known errors; anything else keeps yt-dlp's own last line,
// which is still the most useful thing to show (and to paste into a bug report).
function userErrorMessage(error, lang, { downloading }) {
  const t = translations[lang];
  const kind = errorKind(error);
  if (kind === 'timeout') return downloading ? t.errors.download_timeout : t.errors.lookup_timeout;
  return t.errors[kind] ?? `${t.status.error} (${errorBrief(error)})`;
}

function getLang(ctx) {
  return ctx.from?.language_code === 'ru' ? 'ru' : 'en';
}

function buildCryptoText(lang) {
  const t = translations[lang].donate;
  return [
    `<b>${t.crypto_label}</b>`,
    '',
    `ꘜ GRAM (GRAM):\n<code>${WALLETS.GRAM}</code>`,
    '',
    `₮ USDT (TRC20):\n<code>${WALLETS.USDT_TRC20}</code>`,
    '',
    `₿ BTC (BTC):\n<code>${WALLETS.BTC}</code>`,
    '',
    `⟠ ETH (ERC20):\n<code>${WALLETS.ETH}</code>`,
    '',
    `<i>${t.copied}</i>`,
  ].join('\n');
}

function buildPaymentsText(lang) {
  const t = translations[lang].donate;
  const lines = [`<b>${t.payments_label}</b>`, ''];
  if (DONATE_CARD) lines.push(`💳 Visa/Mastercard:\n<code>${DONATE_CARD}</code>`);
  if (DONATE_CARD && DONATE_CARD_PMR) lines.push('');
  if (DONATE_CARD_PMR) lines.push(`💳 Agroprombank PMR:\n<code>${DONATE_CARD_PMR}</code>`);
  lines.push('', `<i>${t.copied}</i>`);
  return lines.join('\n');
}

function buildSupportText(lang) {
  const t = translations[lang].support;
  return [
    `👨‍💻 <b>${t.label}</b>`,
    '',
    `📧 ${t.email}: <code>badican01117@gmail.com</code>`,
    `💬 ${t.telegram}: <a href="https://t.me/ibadichan">t.me/ibadichan</a>`,
  ].join('\n');
}

function buildDonateKeyboard(lang) {
  const k = translations[lang].donate.keyboard;
  return new InlineKeyboard()
    .text(k.stars, 'donate:stars')
    .text(k.crypto, 'donate:crypto')
    .text(k.payments, 'donate:payments')
    .row()
    .text(k.other, 'donate:other');
}

const bot = new Bot(TELEGRAM_TOKEN, {
  client: { apiRoot: TELEGRAM_API_URL },
});

const userLabel = (ctx) => (ctx.from?.username ? `@${ctx.from.username}` : String(ctx.from?.id));

bot.catch((err) => {
  console.error('Unhandled bot error:', err);
  logError(`необработанная ошибка в обработчике · ${err.ctx ? userLabel(err.ctx) : '?'}`, err.error ?? err);
});

// Error log chat (see error-log.js). Only in production: a local dev run
// shouldn't post its experiments to the log.
const ERROR_LOG_CHAT_ID = process.env.ERROR_LOG_CHAT_ID?.trim() || null;
if (process.env.NODE_ENV === 'production') {
  setErrorLogSender((text) => {
    for (const chatId of ERROR_LOG_CHAT_ID ? [ERROR_LOG_CHAT_ID] : ADMIN_IDS) {
      bot.api.sendMessage(chatId, text, { link_preview_options: { is_disabled: true } })
        .catch((e) => console.error('Failed to send to error log:', e));
    }
  });
  logNow('🟢 Бот запущен');
}

// A stray rejected promise shouldn't take the whole bot down: a crash kills
// every download in progress.
process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err);
  logError('unhandledRejection', err);
});

// Node exits on these anyway; this only gets the reason into the log first.
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
  logCrash(err);
  setTimeout(() => process.exit(1), 3000);
});

// The log group is for the bot's own messages: only commands (/chatid, /stats)
// get through, so e.g. the "bot was added" service message isn't read as a link.
bot.use(async (ctx, next) => {
  if (ERROR_LOG_CHAT_ID && String(ctx.chat?.id) === ERROR_LOG_CHAT_ID && !ctx.message?.text?.startsWith('/')) return;
  return next();
});

// Any send to a private chat that comes back 403 means the user blocked the bot.
bot.api.config.use(async (prev, method, payload, signal) => {
  const res = await prev(method, payload, signal);
  const chatId = Number(payload?.chat_id);
  if (!res.ok && res.error_code === 403 && chatId > 0) markBlocked(chatId);
  return res;
});

// Blocking the bot isn't activity: don't let it bump last_seen_at (DAU/retention).
const isBlockUpdate = (ctx) => ctx.myChatMember?.new_chat_member.status === 'kicked';

bot.use((ctx, next) => {
  if (ctx.from && !ctx.from.is_bot && !isBlockUpdate(ctx)) touchUser(ctx.from);
  return next();
});

// The bot only ever replies, so a user who blocked it rarely triggers a 403;
// Telegram reports the block itself via my_chat_member. Unblocking arrives as
// status 'member' and is handled by touchUser above (it resets blocked_bot).
bot.on('my_chat_member', (ctx) => {
  if (ctx.chat.type === 'private' && isBlockUpdate(ctx)) markBlocked(ctx.from.id);
});

// Only platforms whose yt-dlp ids are stable and unique: the generic extractor
// can return ids like "video" for unrelated pages, and a cache hit there would
// send someone a different file.
const CACHEABLE_PLATFORMS = new Set(['youtube', 'tiktok', 'instagram', 'x', 'facebook', 'vk']);

function buildCacheKey(video, type, quality) {
  const platform = getPlatform(video.url);
  if (!video.id || !CACHEABLE_PLATFORMS.has(platform)) return null;
  return type === 'audio'
    ? `${platform}:${video.id}:audio:mp3`
    : `${platform}:${video.id}:video:${quality ?? 'best'}`;
}

// Sends either a fresh upload (InputFile) or a cached file_id; the caption is
// rebuilt every time, in the current user's language.
function sendMedia(ctx, lang, { type, file, video, quality, duration, fileSize, abr }) {
  const { url, title, uploader } = video;
  if (type === 'audio') {
    const ta = translations[lang].audio;
    const lines = [`🎵 <b>${escapeHtml(title)}</b>`];
    const metaParts = [];
    if (abr) metaParts.push(`🎧 <b>${ta.bitrate}:</b> ${Math.round(abr)} kbps`);
    if (fileSize) metaParts.push(`<b>${ta.size}:</b> ${formatFileSize(fileSize)}`);
    if (metaParts.length) lines.push(metaParts.join(' | '));
    lines.push(`🔗 <a href="${url}"><b>${ta.source}</b></a>`);
    lines.push('');
    if (BOT_USERNAME) lines.push(`@${BOT_USERNAME}`);
    return ctx.replyWithAudio(file, {
      title, performer: uploader ?? undefined, caption: lines.join('\n'), parse_mode: 'HTML',
    });
  }
  const t = translations[lang].video;
  const lines = [`🎬 <b>${escapeHtml(title)}</b>`];
  if (uploader) lines.push(`👤 <b>${t.author}:</b> ${escapeHtml(uploader)}`);
  if (duration) lines.push(`⏱ <b>${t.duration}:</b> ${formatDuration(duration)}`);
  if (quality) {
    const sizePart = fileSize ? ` | <b>${t.size}:</b> ${formatFileSize(fileSize)}` : '';
    lines.push(`⚙️ <b>${t.resolution}:</b> ${quality}${sizePart}`);
  }
  lines.push(`🔗 <a href="${url}"><b>${t.source}</b></a>`);
  lines.push('');
  if (BOT_USERNAME) lines.push(`@${BOT_USERNAME}`);
  return ctx.replyWithDocument(file, { caption: lines.join('\n'), parse_mode: 'HTML' });
}

// processMedia runs detached from the callback handler (so the webhook gets its
// ack), which means bot.catch never sees what escapes it — e.g. the error reply
// itself failing.
function onProcessMediaError(ctx, e) {
  console.error(e);
  logError(`processMedia · ${userLabel(ctx)}`, e);
}

// entry is the card stored by the message handler (see saveCard); token
// identifies it. The card stays usable after a rejection (too long / too
// large) so the user can pick another option, and is deleted once the
// download actually starts.
async function processMedia(ctx, token, entry, quality, type = 'video+audio', sourceMsg = null) {
  const userId = ctx.from.id;
  const lang = getLang(ctx);

  const { videos: videoList, thumbnailUrl, duration, sizeByQuality } = entry;
  const dbType = type === 'audio' ? 'audio' : 'video';
  const dbQuality = type === 'audio' ? null : (quality ?? 'best');
  const record = (video, fields) => recordDownload({
    userId,
    url: video.url,
    platform: getPlatform(video.url),
    videoId: video.id ?? null,
    type: dbType,
    quality: dbQuality,
    ...fields,
  });

  if (type !== 'audio' && sizeByQuality) {
    const estimatedSize = sizeByQuality[quality ?? 'best'] ?? null;
    // yt-dlp's size is an estimate; a cached file already made it through Telegram.
    const cacheKey = buildCacheKey(videoList[0], type, quality);
    const isCached = Boolean(cacheKey && getCachedFile(cacheKey));
    if (estimatedSize !== null && estimatedSize > MAX_FILE_BYTES && !isCached) {
      record(videoList[0], { status: 'rejected', error: 'file_too_large', fileSize: estimatedSize });
      await ctx.reply(`${translations[lang].errors.file_too_large} (~${formatFileSize(estimatedSize)})`);
      return;
    }
  }

  // Cards for too-long videos have no video buttons (see handleLink); this is for
  // cards made before that, or with a different limit.
  if (type !== 'audio' && isTooLongForVideo(duration)) {
    record(videoList[0], { status: 'rejected', error: 'video_too_long' });
    await ctx.reply(translations[lang].errors.video_too_long(MAX_VIDEO_DURATION_MIN, Math.ceil(duration / 60)));
    return;
  }

  deleteCard(token);

  const size = videoList.length;
  let errorSize = 0;
  let infoMsg = null;

  if (sourceMsg) {
    try {
      await ctx.api.deleteMessage(sourceMsg.chat.id, sourceMsg.message_id);
    } catch (e) {
      console.error('Failed to delete source message:', e);
      logError('не удалилась карточка с кнопками', e, { level: 'warn' });
    }

    const loadingCaption = `⏳ ${translations[lang].status.downloading}`;
    try {
      infoMsg = await replyWithOptionalPhoto(ctx, thumbnailUrl, loadingCaption);
    } catch (e) {
      console.error('Failed to send loading message:', e);
      logError('не отправилось «⏳ Загрузка…»', e, { level: 'warn' });
    }
  }

  while (videoList.length > 0) {
    const video = videoList.at(-1);
    const { url, title } = video;
    const safeTitle = title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 200);
    const cacheKey = buildCacheKey(video, type, quality);
    let outputPath = null;
    let fileSize = null;
    let fromCache = false;
    const startedAt = Date.now();

    try {
      const cached = cacheKey ? getCachedFile(cacheKey) : undefined;
      if (cached) {
        try {
          await sendMedia(ctx, lang, {
            type, file: cached.file_id, video, quality, duration,
            fileSize: cached.file_size, abr: cached.bitrate_kbps,
          });
          hitCachedFile(cacheKey);
          fileSize = cached.file_size;
          fromCache = true;
        } catch (e) {
          // 400 = Telegram doesn't accept this file_id any more (e.g. bot token
          // changed): forget it and fall through to a normal download.
          if (e.error_code !== 400) throw e;
          console.error(`[cache] ${cacheKey} rejected, downloading again:`, e.description);
          logError(`кэш: Telegram отверг file_id ${cacheKey}, качаю заново`, e, { level: 'warn' });
          deleteCachedFile(cacheKey);
        }
      }

      if (!fromCache) {
        let abr = null;
        if (type === 'audio') {
          ({ outputPath, abr } = await downloadAudioOnly(url));
        } else {
          outputPath = await downloadVideoAudio(url, quality);
        }
        ({ size: fileSize } = await stat(outputPath));
        const ext = type === 'audio' ? 'mp3' : 'mp4';
        const sent = await sendMedia(ctx, lang, {
          type, file: new InputFile(createReadStream(outputPath), `${safeTitle}.${ext}`),
          video, quality, duration, fileSize, abr,
        });
        const media = sent.audio ?? sent.document ?? sent.video;
        if (cacheKey && media?.file_id) {
          saveCachedFile({
            key: cacheKey,
            fileId: media.file_id,
            fileUniqueId: media.file_unique_id,
            fileSize,
            bitrateKbps: abr ? Math.round(abr) : null,
            title,
          });
        }
      }
      record(video, { status: 'ok', fileSize, fromCache, durationMs: Date.now() - startedAt });
      if (!fromCache && isYouTubeUrl(video.url)) logYoutubeOk();
    } catch (error) {
      errorSize += 1;
      console.error(error);
      record(video, { status: 'error', error: errorReason(error), fileSize, durationMs: Date.now() - startedAt });
      logDownloadError(error, { user: userLabel(ctx), url: video.url, stage: dbType });
      await ctx.reply(userErrorMessage(error, lang, { downloading: true }));
    } finally {
      if (outputPath) await unlink(outputPath).catch(() => {});
    }

    videoList.pop();
  }

  if (infoMsg) {
    try {
      await ctx.api.deleteMessage(infoMsg.chat.id, infoMsg.message_id);
    } catch (e) {
      console.error('Failed to delete loading message:', e);
      logError('не удалилось «⏳ Загрузка…»', e, { level: 'warn' });
    }
  }

  console.log(`[user:${userId}] done: ${size - errorSize}/${size} ok`);

  const okCount = size - errorSize;
  const newCount = okCount > 0 ? addDownloads(userId, okCount) : undefined;
  const prevCount = newCount === undefined ? undefined : newCount - okCount;

  if (newCount !== undefined && Math.floor(newCount / 5) > Math.floor(prevCount / 5)) {
    await ctx.reply(translations[lang].donate.appeal, { reply_markup: buildDonateKeyboard(lang) });
  }
}

const MAIN_RESOLUTIONS = [360, 480, 720, 1080];

const NO_CACHE = { qualities: [], audio: false };

// Which of a single video's options are already in the file_id cache, so the
// keyboard can mark them ⚡. Playlists are skipped: a partly cached playlist
// still has to download the rest.
function findCachedOptions(video, qualityLabels) {
  const qualities = [...qualityLabels, 'best'].filter((q) => {
    const key = buildCacheKey(video, 'video+audio', q === 'best' ? null : q);
    return key && getCachedFile(key);
  });
  const audioKey = buildCacheKey(video, 'audio', null);
  return { qualities, audio: Boolean(audioKey && getCachedFile(audioKey)) };
}

const hasCachedOptions = (cached) => cached.qualities.length > 0 || cached.audio;

// Up to 4 buttons per row.
function chunkRows(buttons) {
  const rows = [];
  for (let i = 0; i < buttons.length; i += 4) rows.push(buttons.slice(i, i + 4));
  return rows;
}

// Cached (⚡) options go first, on their own row, and aren't repeated below;
// the rest of the keyboard is laid out exactly as without a cache.
// Buttons carry the card's token: dl:<token>:<quality | audio | best | more>.
function buildQualityKeyboard(lang, token, qualityLabels, audioAvailable, showAll = false, cached = NO_CACHE, videoAllowed = true) {
  const options = translations[lang].quality_select.options;
  const btn = (text, value) => InlineKeyboard.text(text, `dl:${token}:${value}`);
  const rows = [];

  if (!videoAllowed) {
    if (audioAvailable) rows.push([btn(cached.audio ? options.audio_instant : options.audio, 'audio')]);
    return InlineKeyboard.from(rows);
  }

  const instant = [];
  if (qualityLabels.length === 0 && cached.qualities.includes('best')) instant.push(btn(`⚡ ${options.best}`, 'best'));
  for (const q of qualityLabels) {
    if (cached.qualities.includes(q)) instant.push(btn(`⚡ ${q}`, q));
  }
  if (audioAvailable && cached.audio) instant.push(btn(options.audio_instant, 'audio'));
  rows.push(...chunkRows(instant));

  const mainLabels = MAIN_RESOLUTIONS
    .map((res) => qualityLabels.find((l) => parseInt(l) === res))
    .filter(Boolean);
  const notCached = (q) => !cached.qualities.includes(q);
  const collapsed = !showAll && mainLabels.length > 0;
  const toShow = (collapsed ? mainLabels : qualityLabels).filter(notCached);

  if (qualityLabels.length === 0) {
    // No quality info available (e.g. some platforms) — offer a single download button
    if (notCached('best')) rows.push([btn(`🎬 ${options.best}`, 'best')]);
  } else {
    rows.push(...chunkRows(toShow.map((q) => btn(`🎬 ${q}`, q))));
    const hidden = qualityLabels.filter((q) => !mainLabels.includes(q) && notCached(q));
    if (collapsed && hidden.length > 0) rows.push([btn(options.other, 'more')]);
  }

  if (audioAvailable && !cached.audio) rows.push([btn(options.audio, 'audio')]);

  return InlineKeyboard.from(rows);
}

bot.callbackQuery(/^dl:/, async (ctx) => {
  await ctx.answerCallbackQuery();

  const lang = getLang(ctx);
  // Buttons sent before cards had tokens (dl:720p) don't match and count as expired.
  const match = ctx.callbackQuery.data.match(/^dl:([\w-]+):(.+)$/);
  const entry = match ? getCard(match[1], ctx.from.id) : undefined;
  if (!entry) {
    await ctx.reply(translations[lang].errors.session_expired);
    return;
  }
  const [, token, value] = match;

  if (value === 'more') {
    const keyboard = buildQualityKeyboard(lang, token, entry.qualityLabels, entry.audioAvailable, true, entry.cached, !isTooLongForVideo(entry.duration));
    await ctx.editMessageReplyMarkup({ reply_markup: keyboard }).catch((e) => {
      if (e.error_code !== 400) throw e;
    });
    return;
  }

  const sourceMsg = ctx.callbackQuery.message;
  if (value === 'audio') {
    processMedia(ctx, token, entry, 'best', 'audio', sourceMsg).catch((e) => onProcessMediaError(ctx, e));
  } else {
    processMedia(ctx, token, entry, value === 'best' ? null : value, 'video+audio', sourceMsg).catch((e) => onProcessMediaError(ctx, e));
  }
});

bot.command('start', async (ctx) => {
  const lang = getLang(ctx);
  const username = BOT_USERNAME ? ` @${BOT_USERNAME}` : '';
  await ctx.reply(translations[lang].greeting(username) + '\n\n' + translations[lang].getting_started);
  await ctx.reply(translations[lang].donate.appeal, { reply_markup: buildDonateKeyboard(lang) });
});

bot.command('donate', async (ctx) => {
  const lang = getLang(ctx);
  await ctx.reply(translations[lang].donate.appeal, { reply_markup: buildDonateKeyboard(lang) });
});

bot.command('support', async (ctx) => {
  const lang = getLang(ctx);
  await ctx.reply(buildSupportText(lang), { parse_mode: 'HTML' });
});

// Non-admins fall through to the generic message handler, same as any unknown text.
bot.command('stats', async (ctx, next) => {
  if (!isAdmin(ctx.from?.id)) return next();
  await ctx.reply(buildStatsText(), { parse_mode: 'HTML' });
});

// For setting ERROR_LOG_CHAT_ID: send /chatid in the log group.
bot.command('chatid', async (ctx, next) => {
  if (!isAdmin(ctx.from?.id)) return next();
  await ctx.reply(`chat id: <code>${ctx.chat.id}</code>`, { parse_mode: 'HTML' });
});

bot.command('help', async (ctx) => {
  const lang = getLang(ctx);
  await ctx.reply(translations[lang].help.text, { parse_mode: 'HTML' });
});

bot.callbackQuery('donate:crypto', async (ctx) => {
  const lang = getLang(ctx);
  await ctx.answerCallbackQuery();
  await ctx.reply(buildCryptoText(lang), { parse_mode: 'HTML' });
});

bot.callbackQuery('donate:payments', async (ctx) => {
  const lang = getLang(ctx);
  await ctx.answerCallbackQuery();
  await ctx.reply(buildPaymentsText(lang), { parse_mode: 'HTML' });
});

bot.callbackQuery('donate:other', async (ctx) => {
  const lang = getLang(ctx);
  await ctx.answerCallbackQuery();
  await ctx.reply(buildSupportText(lang), { parse_mode: 'HTML' });
});

const STARS_AMOUNTS = [1, 5, 10, 50, 100, 500];

bot.callbackQuery('donate:stars', async (ctx) => {
  const lang = getLang(ctx);
  const t = translations[lang].donate;
  await ctx.answerCallbackQuery();
  const links = await Promise.all(
    STARS_AMOUNTS.map((n) =>
      ctx.api.createInvoiceLink(
        t.stars_title,
        t.stars_description,
        `donation_${n}`,
        '',
        'XTR',
        [{ label: t.stars_title, amount: n }]
      )
    )
  );
  const keyboard = new InlineKeyboard();
  STARS_AMOUNTS.forEach((n, i) => {
    if (i > 0 && i % 3 === 0) keyboard.row();
    keyboard.url(`⭐ ${n}`, links[i]);
  });
  keyboard.row().text(t.keyboard.stars_custom, 'stars:custom');
  await ctx.reply(t.stars_description, { reply_markup: keyboard });
});

bot.callbackQuery('stars:custom', async (ctx) => {
  const lang = getLang(ctx);
  await ctx.answerCallbackQuery();
  awaitingStarsMap.set(ctx.from.id, true);
  await ctx.reply(translations[lang].donate.stars_enter_amount);
});

bot.on('pre_checkout_query', async (ctx) => {
  await ctx.answerPreCheckoutQuery(true);
});

bot.on('message:successful_payment', async (ctx) => {
  const lang = getLang(ctx);
  const payment = ctx.message.successful_payment;
  const stars = payment.total_amount;
  console.log(`[stars] payment from user:${ctx.from.id} amount:${stars}`);
  recordPayment({
    userId: ctx.from.id,
    kind: 'donation',
    amountStars: stars,
    chargeId: payment.telegram_payment_charge_id,
    payload: payment.invoice_payload,
  });
  await ctx.reply(translations[lang].donate.stars_thanks);
});

// 5 → 20 on 2026-12-12: a real message had 17 links. Not more: lookups run one
// after another (~9 s per YouTube link), every link is its own card, and a burst
// of YouTube requests through the one shared WARP IP risks a bot check for
// everyone. Long lists are meant to become one playlist-style card (ROADMAP,
// playlist rework).
const MAX_LINKS_PER_MESSAGE = 20;

// Links as Telegram itself marked them up (entities), so "look at https://…",
// several links in one message and hidden text links all work. Falls back to
// the whole text for the rare message without entities.
function extractUrls(message) {
  const text = message.text ?? message.caption ?? '';
  const entities = message.entities ?? message.caption_entities ?? [];
  const found = [];
  for (const e of entities) {
    if (e.type === 'url') {
      // "youtu.be/abc" is marked up as a link too, but has no scheme.
      const raw = text.slice(e.offset, e.offset + e.length);
      found.push(/^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    } else if (e.type === 'text_link') {
      found.push(e.url);
    }
  }
  // No entities: accept the text only if it already is a full URL, as before.
  if (found.length === 0 && text.trim()) found.push(text.trim());

  const urls = [];
  for (const candidate of found) {
    try {
      const { protocol } = new URL(candidate);
      if ((protocol === 'http:' || protocol === 'https:') && !urls.includes(candidate)) urls.push(candidate);
    } catch {}
  }
  return urls;
}

// Looks one link up and sends its card with quality buttons. Errors are
// reported per link, so one bad link doesn't stop the others.
async function handleLink(ctx, url, { showUrlInErrors }) {
  const userId = ctx.from.id;
  const lang = getLang(ctx);

  // One 'info' row per link: how many links people send, and how many fail
  // before they even get to pick a quality.
  const lookupStartedAt = Date.now();
  let lookupVideoId = null;
  let lookupRecorded = false;
  const recordLookup = (fields) => {
    lookupRecorded = true;
    recordDownload({
      userId,
      url,
      platform: getPlatform(url),
      videoId: lookupVideoId,
      type: 'info',
      durationMs: Date.now() - lookupStartedAt,
      ...fields,
    });
  };

  try {
    let videos = [];
    let qualityLabels = [];
    let audioAvailable = false;
    let thumbnailUrl = null;
    let caption = null;
    let duration = null;
    let sizeByQuality = null;

    if (isYouTubePlaylist(url)) {
      const playlist = await getPlaylistInfo(url);

      for (const entry of (playlist.entries ?? [])) {
        if (entry.id) {
          videos.push({
            url: `https://www.youtube.com/watch?v=${entry.id}`,
            id: entry.id,
            title: entry.title ?? entry.id,
          });
        }
      }

      if (videos.length > 0) {
        const info = await getVideoInfo(videos[0].url);
        qualityLabels = getQualityLabels(info);
        audioAvailable = hasAudioTrack(info);
        thumbnailUrl = await getBestThumbnailUrl(info);
      }

      caption = `📋 <b>${escapeHtml(playlist.title ?? 'Playlist')}</b>`;
    } else {
      const info = await getVideoInfo(url);
      lookupVideoId = info.id ?? null;
      const title = info.title ?? url;
      duration = info.duration ?? null;
      qualityLabels = getQualityLabels(info);
      audioAvailable = hasAudioTrack(info);
      thumbnailUrl = await getBestThumbnailUrl(info);
      sizeByQuality = Object.fromEntries(
        [...qualityLabels, 'best'].map(q => [q, estimateVideoSize(info, q)])
      );
      // Normalise YouTube URLs to canonical form; keep other URLs as-is.
      // info.id comes from yt-dlp, so it also covers /live/, /embed/ and other
      // URL shapes extractVideoId doesn't parse.
      const canonicalUrl = isYouTubeUrl(url)
        ? `https://www.youtube.com/watch?v=${info.id ?? extractVideoId(url)}`
        : url;
      videos.push({ url: canonicalUrl, id: info.id ?? null, title, uploader: info.uploader ?? info.channel ?? null });
      caption = `<b>${escapeHtml(title)}</b>`;
    }

    if (videos.length === 0) {
      recordLookup({ status: 'error', error: 'empty playlist' });
      return;
    }

    recordLookup({ status: 'ok' });
    if (isYouTubeUrl(url)) logYoutubeOk();

    // Too long for video: offer only audio, rather than video buttons that would
    // refuse on tap. One 'rejected' row so /stats still shows how often the limit bites.
    const videoAllowed = !isTooLongForVideo(duration);
    if (!videoAllowed) {
      const durationMin = Math.ceil(duration / 60);
      recordDownload({
        userId, url: videos[0].url, platform: getPlatform(url), videoId: lookupVideoId,
        type: 'video', status: 'rejected', error: 'video_too_long',
      });
      if (!audioAvailable) {
        const where = showUrlInErrors ? `🔗 ${url}\n` : '';
        await ctx.reply(`${where}${translations[lang].errors.video_too_long(MAX_VIDEO_DURATION_MIN, durationMin)}`, {
          link_preview_options: { is_disabled: true },
        });
        return;
      }
      caption += `\n\n${translations[lang].quality_select.audio_only_too_long(MAX_VIDEO_DURATION_MIN, durationMin)}`;
    }

    const found = isYouTubePlaylist(url) ? NO_CACHE : findCachedOptions(videos[0], qualityLabels);
    const cached = videoAllowed ? found : { ...NO_CACHE, audio: found.audio };
    if (hasCachedOptions(cached)) {
      caption += `\n\n<i>${translations[lang].quality_select.instant_hint}</i>`;
    }

    const token = randomBytes(6).toString('base64url');
    saveCard(token, userId, { videos, thumbnailUrl, qualityLabels, audioAvailable, duration, sizeByQuality, cached });

    const keyboard = buildQualityKeyboard(lang, token, qualityLabels, audioAvailable, false, cached, videoAllowed);
    await replyWithOptionalPhoto(ctx, thumbnailUrl, caption, { parse_mode: 'HTML', reply_markup: keyboard });
  } catch (error) {
    console.error(error);
    if (!lookupRecorded) recordLookup({ status: 'error', error: errorReason(error) });
    logDownloadError(error, { user: userLabel(ctx), url, stage: 'info' });
    const where = showUrlInErrors ? `🔗 ${url}\n` : '';
    await ctx.reply(`${where}${userErrorMessage(error, lang, { downloading: false })}`, {
      link_preview_options: { is_disabled: true },
    });
  }
}

bot.on('message', async (ctx) => {
  const userId = ctx.from.id;
  const text = (ctx.message.text ?? ctx.message.caption)?.trim();
  const lang = getLang(ctx);

  console.log(`[user:${userId}] message: ${text}`);

  if (awaitingStarsMap.get(userId)) {
    const t = translations[lang].donate;
    const amount = parseInt(text);
    if (!amount || amount < 1 || amount > 10000) {
      await ctx.reply(t.stars_invalid_amount);
      return;
    }
    awaitingStarsMap.delete(userId);
    const link = await ctx.api.createInvoiceLink(
      t.stars_title,
      t.stars_description,
      `donation_${amount}`,
      '',
      'XTR',
      [{ label: t.stars_title, amount }]
    );
    const keyboard = new InlineKeyboard().url(`⭐ ${amount}`, link);
    await ctx.reply(t.stars_description, { reply_markup: keyboard });
    return;
  }

  if (!text) {
    await ctx.reply(translations[lang].errors.no_url);
    return;
  }

  const allUrls = extractUrls(ctx.message);
  if (allUrls.length === 0) {
    await ctx.reply(translations[lang].errors.invalid_url);
    return;
  }

  const urls = allUrls.slice(0, MAX_LINKS_PER_MESSAGE);
  if (allUrls.length > urls.length) {
    await ctx.reply(translations[lang].errors.too_many_links(MAX_LINKS_PER_MESSAGE, allUrls.length));
  }

  const status = translations[lang].status;
  const searchingMsg = await ctx.reply(urls.length > 1 ? status.searching_many(urls.length) : status.searching).catch(() => null);

  // One after another, not in parallel: no bursts of yt-dlp requests through WARP.
  for (const url of urls) {
    await handleLink(ctx, url, { showUrlInErrors: urls.length > 1 });
  }

  if (searchingMsg) {
    await ctx.api.deleteMessage(searchingMsg.chat.id, searchingMsg.message_id).catch(() => {});
  }
});

async function setupWebhook() {
  try {
    await bot.api.deleteWebhook({ drop_pending_updates: true });
    await bot.api.setWebhook(TELEGRAM_WEBHOOK_URL);
    console.log('Webhook set:', TELEGRAM_WEBHOOK_URL);
  } catch (err) {
    console.error('Failed to set webhook:', err);
    logError('не удалось установить webhook — бот не получает сообщения', err);
  }
}

// Start the server
if (process.env.NODE_ENV === 'production') {
  // Use Webhooks for the production server
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use(rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false }));
  // Before the webhook handler, which is mounted on every path and would
  // otherwise swallow this request.
  app.get('/health', (_req, res) => {
    res.send('Bot is running');
  });

  // grammy's default onTimeout 'throw' rejects after 10s: Telegram would get a
  // 500 and redeliver the update, so the same link would be processed twice.
  // The message handler routinely exceeds 10s (yt-dlp info extraction through
  // WARP), so just ack the webhook and let the update finish in the background.
  app.use(webhookCallback(bot, 'express', { onTimeout: 'return' }));

  const PORT = process.env.PORT || 3000;

  // Express 5 passes listen errors (e.g. EADDRINUSE) to this callback instead of throwing.
  app.listen(PORT, (err) => {
    if (err) throw err;
    console.log(`Bot listening on port ${PORT}`);
  });

  setupWebhook();
} else {
  // Use Long Polling for development
  bot.start({ drop_pending_updates: true });
}
