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
export function errorBrief(error) {
  const stderr = (error.stderr ?? '').trim();
  return (stderr || (error.message ?? '')).split('\n').filter((l) => l.trim()).at(-1)?.slice(0, 200) ?? '';
}

// Same reason, stripped of the per-video parts so /stats can group by it:
// "ERROR: [youtube] dQw4w9WgXcQ: Sign in to confirm..." -> "Sign in to confirm..."
export function errorReason(error) {
  if (error.error_code) return `telegram ${error.error_code}: ${error.description ?? ''}`.slice(0, 200);
  if (error.killed) return 'timeout';
  return errorBrief(error)
    .replace(/^ERROR:\s*/, '')
    .replace(/^\[[^\]]+\]\s*[^\s:]+:\s*/, '')
    .slice(0, 200);
}
