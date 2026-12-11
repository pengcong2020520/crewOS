FROM alpine@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f

COPY deploy/licenses/Noto-Sans-CJK-OFL.txt /usr/share/licenses/noto-sans-cjk/OFL.txt

# The sandbox command is `ffmpeg` or `ffprobe` appended to ENTRYPOINT.
# Dispatch that token onto the real binary so the tool name is not passed twice.
RUN apk add --no-cache ffmpeg=6.1.2-r2 font-dejavu=2.37-r6 font-noto-cjk=0_git20220127-r1 \
  && font=$(find /usr/share/fonts -name DejaVuSans.ttf | head -n 1) \
  && test -n "$font" \
  && test -f /usr/share/fonts/noto/NotoSansCJK-Regular.ttc \
  && rm -f /usr/share/fonts/noto/NotoSansCJK-Bold.ttc /usr/share/fonts/noto/NotoSerifCJK-*.ttc \
  && mkdir -p /usr/share/fonts/truetype/dejavu \
  && ln -s "$font" /usr/share/fonts/truetype/dejavu/DejaVuSans.ttf \
  && rm -f /usr/bin/wget /usr/bin/curl /usr/bin/nc /usr/bin/netcat \
  && printf '%s\n' \
    '#!/bin/sh' \
    'set -eu' \
    'if [ "${1-}" = "capabilities" ]; then' \
    '  [ "${2-}" = "--check" ] && [ "$#" -eq 2 ] || { echo MEDIA_TEXT_CAPABILITY_COMMAND >&2; exit 64; }' \
    '  filters=$(/usr/bin/ffmpeg -hide_banner -filters 2>/dev/null) || { echo MEDIA_TEXT_CAPABILITY_FFMPEG >&2; exit 65; }' \
    '  for filter in drawtext subtitles ass; do' \
    '    printf "%s\\n" "$filters" | grep -Eq "[[:space:]]${filter}[[:space:]]" || { echo "MEDIA_TEXT_CAPABILITY_FILTER_${filter}" >&2; exit 65; }' \
    '  done' \
    '  /usr/bin/fc-list :lang=zh | grep -q "NotoSansCJK-Regular.ttc" || { echo MEDIA_TEXT_CAPABILITY_ZH_FONT >&2; exit 65; }' \
    '  /usr/bin/fc-match -f "%{family}\\n" "Noto Sans CJK SC" | grep -q "Noto Sans CJK SC" || { echo MEDIA_TEXT_CAPABILITY_SC_FONT >&2; exit 65; }' \
    '  printf "%s  %s\\n" b76b0433203017ca80401b2ee0dd69350349871c4b19d504c34dbdd80541690a /usr/share/fonts/noto/NotoSansCJK-Regular.ttc | sha256sum -c - >/dev/null || { echo MEDIA_TEXT_CAPABILITY_FONT_HASH >&2; exit 65; }' \
    '  echo MEDIA_TEXT_CAPABILITY_OK' \
    '  exit 0' \
    'fi' \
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
