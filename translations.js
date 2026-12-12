// Minutes as "3 h 25 min" / "3 ч 25 мин".
const hoursMinutes = (min, h, m) => {
  const hours = Math.floor(min / 60);
  const rest = min % 60;
  if (hours === 0) return `${rest} ${m}`;
  return rest === 0 ? `${hours} ${h}` : `${hours} ${h} ${rest} ${m}`;
};
const enHM = (min) => hoursMinutes(min, 'h', 'min');
const ruHM = (min) => hoursMinutes(min, 'ч', 'мин');

const translations = {
  en: {
    greeting: (username) =>
      `🚀 Hi! I'm${username} — a video & audio downloader.`,
    language_select: {
      label: "Please select your language",
      value: "🇬🇧 English",
    },
    getting_started:
      "Send me a video link — YouTube, TikTok, Instagram, Twitter/X, Vimeo and more.\n\n/donate — support the project\n/help — how to use\n/support — contact developer",
    status: {
      searching: "Searching video…",
      searching_many: (n) => `Found ${n} links, searching…`,
      found: "Found:",
      downloading: "Downloading…",
      success: "Successfully downloaded!",
      error: "Oops! Something went wrong.",
    },
    errors: {
      no_url: "No url provided.",
      invalid_url: "Copy the video link and send it to the bot",
      session_expired: "Session expired. Please send the link again.",
      file_too_large:
        "The file is too large for Telegram (max 2 GB). Try a lower quality.",
      video_too_long: (maxMin, videoMin) => `This video is too long (${enHM(videoMin)}): I download videos up to ${enHM(maxMin)}.`,
      too_many_links: (max, found) => `Found ${found} links — I'll process the first ${max}. Send the rest in another message.`,
      download_timeout: "Download took too long and was stopped. Try a lower quality or audio only.",
      lookup_timeout: "The site is taking too long to respond. Try sending the link again in a minute.",
      youtube_blocked: "YouTube is temporarily restricting the bot. Try again in an hour — TikTok and other sites still work.",
      video_unavailable: "YouTube says this video is unavailable: removed, private or blocked by the copyright holder. If it opens on YouTube, try again later.",
      telegram_flood: "Telegram paused sending: too many files in a row. Wait a minute and try again.",
    },
    quality_select: {
      label: "Select quality:",
      options: {
        best: "Best",
        other: "▼ Other",
        audio: "🎶 Audio",
        audio_instant: "⚡ Audio",
      },
      instant_hint: "⚡ — already saved, arrives instantly",
      audio_only_too_long: (maxMin, videoMin) => `⏱ The video is ${enHM(videoMin)} long — over the ${enHM(maxMin)} limit, so only audio is available.`,
    },
    donate: {
      label: "Support the project",
      appeal:
        "💛 This bot runs purely on donations — no ads, no spam. If it saves you time, consider supporting!",
      keyboard: {
        crypto: "₿ Crypto",
        payments: "💳 Cards & transfers",
        other: "💬 Other",
        stars: "⭐ Stars",
        stars_custom: "✏️ Custom amount",
      },
      crypto_label: "Cryptocurrency",
      payments_label: "Cards & transfers",
      copied: "Tap an address to copy it.",
      other_payments: "Other payment methods — write me",
      stars_title: "Support the bot",
      stars_description: "Choose an amount or enter your own",
      stars_thanks: "Thank you for your support! Every star counts.",
      stars_enter_amount: "Enter the number of stars (1–10000):",
      stars_invalid_amount:
        "Invalid amount. Please enter a number between 1 and 10000.",
    },
    support: {
      label: "Contact and Support",
      email: "Email",
      telegram: "Telegram",
    },
    help: {
      text: "❓ <b>How to use the bot</b>\n\nSend a video link — YouTube, TikTok, Instagram, Twitter/X, Vimeo and more.\n\n<b>Supported:</b>\n• Regular videos\n• YouTube playlists (quality from first video applies to all)\n• Audio-only (great for podcasts and audiobooks)\n\n<b>Limitations:</b>\n• Very long videos can only be downloaded as audio\n• Age-restricted or region-locked videos may fail\n\n<b>If something goes wrong:</b>\n• Try a lower quality\n• Resend the link\n• Use /start to reset if the bot seems stuck",
    },
    audio: {
      open_original: "Open original",
      bitrate: "Bitrate",
      size: "Size",
      source: "Source",
    },
    video: {
      author: "Author",
      duration: "Duration",
      resolution: "Resolution",
      size: "Size",
      source: "Source",
    },
  },
  ru: {
    greeting: (username) => `🚀 Привет! Я${username} — скачиваю видео и аудио.`,
    language_select: {
      label: "Пожалуйста, выберите свой язык",
      value: "🇷🇺 Русский",
    },
    getting_started:
      "Отправь ссылку на видео — YouTube, TikTok, Instagram, Twitter/X, Vimeo и другие.\n\n/donate — поддержать проект\n/help — как пользоваться\n/support — связаться с разработчиком",
    status: {
      searching: "Поиск видео…",
      searching_many: (n) => `Нашёл ссылок: ${n}, ищу…`,
      found: "Найдено:",
      downloading: "Загрузка…",
      success: "Успех!",
      error: "Упс, что-то пошло не так.",
    },
    errors: {
      no_url: "URL-адрес не указан.",
      invalid_url: "Скопируй ссылку на видео/фото и отправь боту",
      session_expired: "Сессия устарела. Пожалуйста, отправь ссылку заново.",
      file_too_large:
        "Файл слишком большой для Telegram (макс. 2 ГБ). Попробуй качество ниже.",
      video_too_long: (maxMin, videoMin) => `Видео слишком длинное (${ruHM(videoMin)}): видео скачиваю до ${ruHM(maxMin)}.`,
      too_many_links: (max, found) => `Нашёл ссылок: ${found} — обработаю первые ${max}. Остальные пришли отдельным сообщением.`,
      download_timeout: "Скачивание заняло слишком много времени и было остановлено. Попробуй качество пониже или только аудио.",
      lookup_timeout: "Сайт слишком долго не отвечает. Попробуй отправить ссылку ещё раз через минуту.",
      youtube_blocked: "YouTube временно ограничил бота. Попробуй через час — TikTok и другие сайты работают.",
      video_unavailable: "YouTube пишет, что видео недоступно: его удалили, скрыли или заблокировал правообладатель. Если на YouTube оно открывается — попробуй позже.",
      telegram_flood: "Telegram временно ограничил отправку: слишком много файлов подряд. Подожди минуту и попробуй ещё раз.",
    },
    quality_select: {
      label: "Выберите качество:",
      options: {
        best: "Лучшее",
        other: "▼ Другие",
        audio: "🎶 Аудио",
        audio_instant: "⚡ Аудио",
      },
      instant_hint: "⚡ — уже готово, придёт мгновенно",
      audio_only_too_long: (maxMin, videoMin) => `⏱ Видео длится ${ruHM(videoMin)} — это больше лимита ${ruHM(maxMin)}, поэтому доступно только аудио.`,
    },
    donate: {
      label: "Поддержать проект",
      appeal:
        "💛 Бот существует исключительно на пожертвования — без рекламы и спама. Если полезен — поддержи!",
      keyboard: {
        crypto: "₿ Крипта",
        payments: "💳 Карты и переводы",
        other: "💬 Другое",
        stars: "⭐ Звёзды",
        stars_custom: "✏️ Своя сумма",
      },
      crypto_label: "Криптовалюта",
      payments_label: "Карты и переводы",
      copied: "Нажми на адрес, чтобы скопировать.",
      other_payments: "Другие способы оплаты — напиши мне",
      stars_title: "Поддержать бота",
      stars_description: "Выбери количество звёзд или укажи желаемое",
      stars_thanks: "Спасибо за поддержку! Каждая звезда важна.",
      stars_enter_amount: "Введи количество звёзд (1–10000):",
      stars_invalid_amount: "Неверное количество. Введи число от 1 до 10000.",
    },
    support: {
      label: "Контакты и поддержка",
      email: "Почта",
      telegram: "Телеграм",
    },
    help: {
      text: "❓ <b>Как пользоваться ботом</b>\n\nОтправь ссылку на видео — YouTube, TikTok, Instagram, Twitter/X, Vimeo и другие.\n\n<b>Поддерживается:</b>\n• Обычные видео\n• Плейлисты YouTube (качество выбирается по первому видео)\n• Только аудио (удобно для подкастов и аудиокниг)\n\n<b>Ограничения:</b>\n• Очень длинные видео можно скачать только как аудио\n• Видео с возрастным ограничением или региональной блокировкой могут не работать\n\n<b>Если что-то пошло не так:</b>\n• Попробуй другое качество\n• Отправь ссылку ещё раз\n• Используй /start чтобы сбросить бота, если он завис",
    },
    audio: {
      open_original: "Открыть оригинал",
      bitrate: "Битрейт",
      size: "Размер",
      source: "Источник",
    },
    video: {
      author: "Автор",
      duration: "Длительность",
      resolution: "Разрешение",
      size: "Размер",
      source: "Источник",
    },
  },
};

export default translations;
