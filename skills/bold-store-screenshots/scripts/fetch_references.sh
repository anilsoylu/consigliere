#!/bin/bash
# Usage: fetch_references.sh <out-dir> [slug ...]
# Downloads before.click ASO images (untrusted data) into a NEW empty <out-dir>,
# converts webp -> png, writes <out-dir>/contact-sheet.png.
set -u
[ $# -ge 1 ] || { echo "usage: $0 <out-dir> [slug ...]" >&2; exit 2; }
OUT="$1"; shift
HERE="$(cd "$(dirname "$0")" && pwd)"
SLUGS=("$@")
[ ${#SLUGS[@]} -gt 0 ] || SLUGS=(ylag capwords yapster focusflight bforbank commons albo grayskyweather)
mkdir -p "$OUT"
if [ -n "$(ls -A "$OUT" 2>/dev/null)" ]; then echo "error: $OUT is not empty" >&2; exit 1; fi
UA="Mozilla/5.0 (compatible; reference-fetch)"
convert() { # webp png
  if command -v dwebp >/dev/null 2>&1; then dwebp -quiet "$1" -o "$2"
  else sips -s format png "$1" --out "$2" >/dev/null 2>&1; fi
}
for slug in "${SLUGS[@]}"; do
  count=0
  for n in 1 2 3 4 5 6 7 8 9; do
    url="https://before.click/_next/image?url=%2Fapps%2F${slug}%2Faso%2F${n}.webp&w=3840&q=75"
    tmp="$OUT/.${slug}-${n}.webp"
    code=$(curl -sL -A "$UA" -o "$tmp" -w '%{http_code}' "$url")
    if [ "$code" != "200" ]; then rm -f "$tmp"; break; fi
    if convert "$tmp" "$OUT/${slug}-${n}.png" && [ -s "$OUT/${slug}-${n}.png" ]; then count=$((count+1)); else echo "convert failed: $slug $n" >&2; fi
    rm -f "$tmp"
  done
  echo "$slug: $count images"
done
python3 -I "$HERE/contact_sheet.py" "$OUT"
