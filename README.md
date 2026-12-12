# TikTokZoomerOkBot

Telegram-бот для скачивания видео и аудио с YouTube, TikTok и других платформ.

## Как это работает

```
Telegram серверы
      ↓ MTProto (исходящее соединение с VPS)
Local Telegram Bot API  (Docker-контейнер, порт 8081)
      ↓ webhook  http://bot:3000  (Docker-сеть, без интернета)
Node.js бот             (Docker-контейнер, порт 3000)
```

- Оба сервиса общаются **внутри Docker-сети** `bot-network` — в интернет трафик не выходит
- nginx проксирует внешний HTTPS на Bot API (`api-telegram.duckdns.org` → `127.0.0.1:8081`) — нужен только для внешнего доступа к Bot API
- Бот стартует только после того как Bot API прошёл healthcheck (`depends_on: condition: service_healthy`)
- Третий контейнер `bgutil-provider` генерирует PO Token для yt-dlp (обход бот-детекта YouTube), не требует
  доступа снаружи, общается с ботом только по внутренней Docker-сети
- Четвёртый контейнер `warp` — бесплатный туннель Cloudflare WARP, отдаёт SOCKS5-прокси на `warp:1080`.
  YouTube блокирует IP датацентра VPS, а IP Cloudflare обычно пропускает. Через WARP ходят **только
  YouTube-запросы** (`YTDLP_PROXY` задан в `docker-compose.yml`), TikTok и остальные — напрямую.
  Порт наружу не открыт намеренно, иначе это открытый прокси для всего интернета

## Структура на VPS

```
/home/deployer/
  tiktok-zoomer-ok-bot/     ← этот репозиторий
    Dockerfile
    docker-compose.yml
  telegram-bot-api/          ← исходники Local Bot API (отдельный репо)
  data/                      ← данные, не в git
    .env.production.local
    cookies.txt
    bot-files/               ← файлы Telegram Bot API (volume)
    logs/                    ← логи бота (volume)
    db/                      ← SQLite: bot.db (+ -wal, -shm) и backups/ (volume)
    warp/                    ← регистрация WARP (volume, создаётся сама)
```

## Переменные окружения

| Файл | Когда используется |
|---|---|
| `.env` | Локальная разработка (long polling) |
| `.env.production.local` | Production на VPS (не в git) |

```env
TELEGRAM_TOKEN=         # токен от BotFather
TELEGRAM_API_ID=        # с my.telegram.org
TELEGRAM_API_HASH=      # с my.telegram.org
TELEGRAM_API_URL=       # локально: https://api-telegram.duckdns.org
                        # прод:     http://telegram-bot-api:8081
TELEGRAM_WEBHOOK_URL=   # локально: https://api-telegram.duckdns.org
                        # прод:     http://bot:3000
ADMIN_ID=               # Telegram user ID администратора (можно несколько через запятую) — доступ к /stats
ERROR_LOG_CHAT_ID=      # только прод: id группы для лога ошибок (узнать: добавить бота в группу, отправить /chatid); пусто → в личку ADMIN_ID
BOT_USERNAME=           # username бота без @
MAX_VIDEO_DURATION_MIN= # лимит длины для видео в минутах (прод: 180); аудио не ограничено; пусто — без лимита
BGUTIL_PROVIDER_URL=    # только прод: http://bgutil-provider:4416
                        # PO Token провайдер для yt-dlp (обход "Sign in to confirm you're not a bot")
YTDLP_PROXY=            # прокси для YouTube-запросов yt-dlp. В проде уже задан в docker-compose.yml
                        # (socks5://warp:1080), в .env.production.local не нужен
DB_PATH=                # путь к SQLite-базе. Локально по умолчанию ./bot.db,
                        # в проде задан в docker-compose.yml (/app/db/bot.db)
```

## Локальная разработка

```bash
pnpm install
pnpm dev   # long polling, webhook не нужен
```

---

## Production (VPS)

### Первый деплой

```bash
# 1. Клонировать репозиторий (на VPS от пользователя deployer)
git clone git@github.com:Ibadichan/save-yt-media-bot.git /home/deployer/tiktok-zoomer-ok-bot

# 2. Создать папку для данных
mkdir -p /home/deployer/data/{bot-files,logs,db}
# Бот в контейнере работает от пользователя node (uid 1000) и должен писать в db/
sudo chown 1000:1000 /home/deployer/data/db

# 3. Скопировать секреты (с локальной машины)
scp .env.production.local deployer@89.167.118.114:/home/deployer/data/.env.production.local
scp cookies.txt deployer@89.167.118.114:/home/deployer/data/cookies.txt

# 4. Собрать и запустить (собирается и бот, и telegram-bot-api из исходников)
cd /home/deployer/tiktok-zoomer-ok-bot
docker compose up -d --build
```

### Редеплой после изменений в боте

```bash
cd /home/deployer/tiktok-zoomer-ok-bot
git pull
docker compose build bot
docker compose up -d bot
```

### Обновить cookies.txt

Симптом: «Sign in to confirm you're not a bot» на YouTube-ссылках. Сначала понять причину (заблокирован
адрес WARP или протухли cookies) — см. ROADMAP, раздел 2.

**Как выгрузить cookies YouTube, чтобы жили дольше** (способ из инструкции yt-dlp — браузер не должен
больше трогать выгруженную сессию):

1. Новое окно **инкогнито** → войти в **отдельный Google-аккаунт бота** (не личный).
2. В этой же вкладке открыть только `https://www.youtube.com/robots.txt`.
3. Выгрузить cookies расширением «Get cookies.txt LOCALLY» (разрешить ему работу в инкогнито).
4. **Сразу закрыть окно** и больше не заходить в этот аккаунт в браузере.

Склеить с остальными cookies (строки TikTok и других сайтов остаются как были):

```bash
{
  echo "# Netscape HTTP Cookie File"
  echo "# https://curl.haxx.se/rfc/cookie_spec.html"
  echo "# This is a generated file! Do not edit."
  echo
  grep -v '^#' www.youtube.com_cookies.txt | grep -v '^$'
  grep -v '^#' cookies.txt | grep -v '^$' | grep -Ev '(^|\.)youtube\.com|(^|\.)google\.com'
} > cookies.txt.new
mv cookies.txt.new cookies.txt
rm www.youtube.com_cookies.txt
```

```bash
# С локальной машины:
scp cookies.txt deployer@89.167.118.114:/home/deployer/data/cookies.txt

# Перезапуск обязателен: бот копирует cookies.txt во временный файл один раз
# при старте (yt-dlp перезаписывает cookie-файл, а оригинал должен оставаться нетронутым),
# поэтому новый файл без рестарта не подхватится.
docker compose restart bot
```

### Обновить .env.production.local

```bash
# С локальной машины:
scp .env.production.local deployer@89.167.118.114:/home/deployer/data/.env.production.local

# Перезапустить бота чтобы подхватил новые переменные:
cd /home/deployer/tiktok-zoomer-ok-bot
docker compose up -d bot
```

### Обновить yt-dlp (ошибка "Requested format is not available")

YouTube часто ломает yt-dlp, и фиксы первыми выходят в nightly-сборках. Поэтому
`entrypoint.sh` при **каждом старте контейнера** ставит свежий nightly yt-dlp — пересобирать
образ не нужно, достаточно перезапуска:

```bash
docker compose restart bot
docker compose logs bot | grep "yt-dlp version"
```

Кроме того, cron каждую ночь обновляет yt-dlp прямо внутри работающего контейнера — без
рестарта, бот не падает и текущие скачивания не обрываются (`crontab -e` у deployer):

```
0 4 * * * (date; docker exec tiktok-zoomer-ok-bot pip install --no-cache-dir --quiet --upgrade --pre "yt-dlp[default,curl-cffi]" && docker exec tiktok-zoomer-ok-bot yt-dlp --version) >> /home/deployer/data/yt-dlp-update.log 2>&1
```

Проверить, что cron отработал:

```bash
tail /home/deployer/data/yt-dlp-update.log
```

Плагин `bgutil-ytdlp-pot-provider` намеренно **не** обновляется автоматически: его версия
должна совпадать с образом `bgutil-provider`. Чтобы обновить — поменять версию в двух местах
(`BGUTIL_VERSION` в `Dockerfile` и тег образа в `docker-compose.yml`) и пересобрать.

### WARP (прокси для YouTube)

```bash
# Проверить, что YouTube отдаёт видео через WARP — должно напечатать название ролика
# (те же флаги, что передаёт бот: без --js-runtimes yt-dlp не проходит проверки YouTube)
docker compose exec bot yt-dlp -4 --proxy socks5://warp:1080 --cookies /tmp/yt-dlp-cookies.txt \
  --js-runtimes node:/usr/local/bin/node --remote-components ejs:github \
  --extractor-args "youtubepot-bgutilhttp:base_url=http://bgutil-provider:4416" \
  --print title "https://www.youtube.com/watch?v=jNQXAC9IVRw"

# Если YouTube забанил IP WARP — перерегистрироваться (может выдать другой IP)
docker compose stop warp
sudo rm -rf /home/deployer/data/warp
docker compose up -d warp
docker compose restart bot

# Отключить WARP — закомментировать YTDLP_PROXY в docker-compose.yml и:
docker compose up -d bot
```

### База данных (SQLite) и /stats

Статистика пишется в `/home/deployer/data/db/bot.db`: пользователи, каждая ссылка и каждое скачивание
(успех / ошибка / отклонено), платежи Stars. Там же кэш `file_id` (`file_cache`): видео, которое уже кто-то
скачивал в том же качестве, отправляется повторно без скачивания. Схема создаётся и мигрирует сама при старте бота
(`db.js`, `PRAGMA user_version`). Команда `/stats` в боте отвечает только `ADMIN_ID`.

Node 22 помечает `node:sqlite` как экспериментальный — `ExperimentalWarning` в логе при старте это нормально.

**Бэкап.** Раз в день, хранятся 7 последних копий в `/home/deployer/data/db/backups/`.
Скрипт делает `VACUUM INTO` — копия консистентна даже во время записи (простой `cp` — нет).
`crontab -e` у deployer:

```
30 3 * * * docker exec tiktok-zoomer-ok-bot node scripts/backup-db.js >> /home/deployer/data/db-backup.log 2>&1
```

Бэкапы лежат на том же диске, что и база: от умершего VPS они не спасут. Время от времени забирать к себе:

```bash
scp 'deployer@89.167.118.114:/home/deployer/data/db/backups/bot-*.db' .
```

**Посмотреть данные руками:**

```bash
sudo apt install sqlite3
sqlite3 /home/deployer/data/db/bot.db   # если uid deployer не 1000 — через sudo
sqlite> SELECT platform, COUNT(*) FROM downloads WHERE status = 'ok' GROUP BY platform;
```

**Восстановить из бэкапа:**

```bash
docker compose stop bot
cd /home/deployer/data/db
rm -f bot.db-wal bot.db-shm
cp backups/bot-<дата>.db bot.db
docker compose start bot
```

### Полезные команды

```bash
# Статус контейнеров
docker compose ps

# Логи бота (live)
docker compose logs -f bot

# Логи Bot API (live)
docker compose logs -f telegram-bot-api

# Перезапустить всё
docker compose restart

# Остановить всё
docker compose down
```
