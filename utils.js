export function isYouTubeUrl(url) {
  try {
    const { hostname } = new URL(url);
    return ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be'].includes(hostname);
  } catch {
    return false;
  }
}

export function isYouTubePlaylist(url) {
  try {
    const parsedUrl = new URL(url);
    return (
      isYouTubeUrl(url) &&
      parsedUrl.searchParams.has("list") &&
      parsedUrl.pathname.includes("playlist")
    );
  } catch (error) {
    return false;
  }
}

export function extractVideoId(url) {
  const parsedUrl = new URL(url);

  if (parsedUrl.hostname === 'youtu.be') {
    return parsedUrl.pathname.slice(1);
  }

  if (parsedUrl.pathname.startsWith('/shorts/')) {
    return parsedUrl.pathname.split('/shorts/')[1].split('/')[0];
  }

  return parsedUrl.searchParams.get('v');
}

const PLATFORM_HOSTS = {
  youtube: ['youtube.com', 'youtu.be'],
  tiktok: ['tiktok.com'],
  instagram: ['instagram.com'],
  x: ['x.com', 'twitter.com'],
  facebook: ['facebook.com', 'fb.watch'],
  vk: ['vk.com', 'vkvideo.ru'],
};

// Known platforms by name; anything else by its bare hostname, so /stats still
// shows which unlisted sites people use.
export function getPlatform(url) {
  let hostname;
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    return 'unknown';
  }
  for (const [platform, hosts] of Object.entries(PLATFORM_HOSTS)) {
    if (hosts.some((h) => hostname === h || hostname.endsWith(`.${h}`))) return platform;
  }
  return hostname.replace(/^(www|m)\./, '');
}

// Last meaningful line of a yt-dlp / Telegram error, as shown to the user.
// execFile's message starts with "Command failed: <full yt-dlp command>"; when
// stderr is empty (e.g. killed on timeout) that line is all there is, and it's
// noise for the user, so it never makes it into the brief.
export function errorBrief(error) {
  if (error.killed) return 'timeout';
  const stderr = (error.stderr ?? '').trim();
  return (stderr || (error.message ?? ''))
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('Command failed:'))
    .at(-1)?.slice(0, 200) || `exit code ${error.code ?? '?'}`;
}

// Known kinds get their own user-facing text (translations errors.<kind>) and are
// also what /stats groups by, so different wordings of one problem count as one.
// Matched against the brief, which still has yt-dlp's "[extractor]" prefix: the
// texts for these kinds talk about YouTube.
const ERROR_PATTERNS = [
  ['youtube_blocked', /\[youtube\].*Sign in to confirm you.re not a bot/],
  ['video_unavailable', /\[youtube\].*Video unavailable/],
];

export function errorKind(error) {
  if (error.error_code === 413) return 'file_too_large';
  if (error.error_code === 429) return 'telegram_flood';
  if (error.killed) return 'timeout';
  const brief = errorBrief(error);
  return ERROR_PATTERNS.find(([, re]) => re.test(brief))?.[0] ?? null;
}

// Same reason, stripped of the per-video parts so /stats can group by it:
// "ERROR: [youtube] dQw4w9WgXcQ: Sign in to confirm..." -> "Sign in to confirm..."
export function errorReason(error) {
  const kind = errorKind(error);
  if (kind) return kind;
  if (error.error_code) return `telegram ${error.error_code}: ${error.description ?? ''}`.slice(0, 200);
  return errorBrief(error)
    .replace(/^ERROR:\s*/, '')
    .replace(/^\[[^\]]+\]\s*[^\s:]+:\s*/, '')
    .slice(0, 200);
}
