#!/bin/sh
# YouTube breaks yt-dlp every few weeks and fixes land in nightly builds first,
# so pull the latest nightly on every start instead of waiting for a rebuild.
# A failed upgrade (PyPI down, no network) must not stop the bot: the version
# baked into the image is still usable.
echo "Upgrading yt-dlp..."
timeout 120 pip install --no-cache-dir --quiet --upgrade --pre "yt-dlp[default,curl-cffi]" \
  || echo "yt-dlp upgrade failed, keeping the installed version"
echo "yt-dlp version: $(yt-dlp --version)"

exec "$@"
