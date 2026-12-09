FROM node:22-slim

# Must match the bgutil-provider image tag in docker-compose.yml.
ARG BGUTIL_VERSION=2.0.2

RUN apt-get update && apt-get install -y ffmpeg python3 python3-venv && \
    rm -rf /var/lib/apt/lists/*

# yt-dlp lives in a venv owned by the runtime user so entrypoint.sh can
# upgrade it on every container start without root.
ENV YTDLP_VENV=/opt/yt-dlp
ENV PATH="${YTDLP_VENV}/bin:${PATH}"
RUN python3 -m venv "$YTDLP_VENV" && \
    pip install --no-cache-dir --pre "yt-dlp[default,curl-cffi]" "bgutil-ytdlp-pot-provider==${BGUTIL_VERSION}" && \
    chown -R node:node "$YTDLP_VENV"

WORKDIR /app

COPY package.json pnpm-lock.yaml ./
RUN corepack enable && pnpm install --frozen-lockfile --prod

COPY . .

RUN mkdir -p /app/logs /app/db && chown -R node:node /app/logs /app/db

ENV NODE_ENV=production

USER node

ENTRYPOINT ["./entrypoint.sh"]
CMD ["node", "index.js"]
