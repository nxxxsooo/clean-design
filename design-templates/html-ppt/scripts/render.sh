#!/usr/bin/env bash
# html-ppt :: render.sh — installed Chrome screenshot(s)
#
# Usage:
#   render.sh <html-file>                     # one PNG, slide 1
#   render.sh <html-file> <N>                 # N PNGs, slides 1..N, via #/k
#   render.sh <html-file> all                 # autodetect .slide count
#   render.sh <html-file> <N> <out-dir>       # custom output dir
#
set -euo pipefail

FILE="${1:-}"
if [[ -z "$FILE" ]]; then
  echo "usage: render.sh <html> [N|all] [out-dir]" >&2
  exit 1
fi
if [[ ! -f "$FILE" ]]; then
  echo "error: $FILE not found" >&2
  exit 1
fi

COUNT="${2:-1}"
OUT="${3:-}"

ABS="$(cd "$(dirname "$FILE")" && pwd)/$(basename "$FILE")"
STEM="$(basename "${FILE%.*}")"
case "$(uname -s)" in
  Darwin) CHROME="${OD_CHROME_PATH:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}" ;;
  *) CHROME="${OD_CHROME_PATH:-$(command -v google-chrome || true)}" ;;
esac
if [[ ! -x "$CHROME" ]]; then
  echo "error: install Google Chrome before rendering PNGs" >&2
  exit 1
fi
PROFILE="$(mktemp -d)"
trap 'rm -rf -- "$PROFILE"' EXIT

if [[ "$COUNT" == "all" ]]; then
  COUNT="$(grep -c 'class="slide"' "$FILE" || true)"
  [[ -z "$COUNT" || "$COUNT" -lt 1 ]] && COUNT=1
fi

if [[ -z "$OUT" ]]; then
  if [[ "$COUNT" -gt 1 ]]; then
    OUT="$(dirname "$FILE")/${STEM}-png"
    mkdir -p "$OUT"
  fi
fi

render_one() {
  local url="$1" target="$2"
  local screenshot="$PROFILE/slide.png"
  rm -f -- "$screenshot"
  if ! "$CHROME" --headless --no-first-run --no-default-browser-check \
    "--user-data-dir=$PROFILE" --window-size=1920,1080 --force-device-scale-factor=1 \
    --virtual-time-budget=4000 "--screenshot=$screenshot" "$url" || [[ ! -s "$screenshot" ]]; then
    echo "error: installed Chrome failed to render slide: $url" >&2
    exit 1
  fi
  mv -- "$screenshot" "$target"
  echo "  ✔ $target"
}

if [[ "$COUNT" == "1" ]]; then
  OUT_FILE="${OUT:-$(dirname "$FILE")/${STEM}.png}"
  render_one "file://$ABS" "$OUT_FILE"
else
  for i in $(seq 1 "$COUNT"); do
    render_one "file://$ABS#/$i" "$OUT/${STEM}_$(printf '%02d' "$i").png"
  done
fi

echo "done: rendered $COUNT slide(s) from $FILE"
