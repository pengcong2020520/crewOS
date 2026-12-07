FROM alpine@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f

# The sandbox command is `ffmpeg` or `ffprobe` appended to ENTRYPOINT.
# Dispatch that token onto the real binary so the tool name is not passed twice.
RUN apk add --no-cache ffmpeg font-dejavu \
  && font=$(find /usr/share/fonts -name DejaVuSans.ttf | head -n 1) \
  && test -n "$font" \
  && mkdir -p /usr/share/fonts/truetype/dejavu \
  && ln -s "$font" /usr/share/fonts/truetype/dejavu/DejaVuSans.ttf \
  && rm -f /usr/bin/wget /usr/bin/curl /usr/bin/nc /usr/bin/netcat \
  && printf '%s\n' \
    '#!/bin/sh' \
    'set -eu' \
    'if [ "${1-}" = "ffmpeg" ] || [ "${1-}" = "ffprobe" ]; then' \
    '  tool=$1' \
    '  shift' \
    '  exec "/usr/bin/$tool" "$@"' \
    'fi' \
    'exec /usr/bin/ffmpeg "$@"' \
    > /usr/local/bin/ffmpeg \
  && chmod 0555 /usr/local/bin/ffmpeg \
  && rm -rf /var/cache/apk/*

ENV PATH=/usr/local/bin:/usr/bin:/bin
USER 65534:65534
ENTRYPOINT ["ffmpeg"]
