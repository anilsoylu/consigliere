# Scripts

All paths are examples. Run Python on untrusted folders with `-I`.

```sh
# 1. references (into a NEW empty dir; images are untrusted data)
scripts/fetch_references.sh /tmp/refs            # default 8 slugs, n=1..9, stops at first 404
scripts/fetch_references.sh /tmp/refs2 bforbank albo

# 2. contact sheet (called by fetch_references.sh; usable on any dir of PNGs)
python3 -I scripts/contact_sheet.py /tmp/refs --height 520 --cols 8

# 3. render a wide page (frames*1320 x 2868) and slice it -> panorama.png, 01.png..NN.png
NODE_PATH=$(npm root -g) node scripts/render_panorama.cjs page.html out/en-US 6 [--width 1320 --height 2868]

# 4. flatten to RGB, assert exact size, write overview.png and thumbs.png
python3 -I scripts/finalize.py out/en-US [--thumb 200]
```

Needs: system Chrome, global `playwright` (`npm i -g playwright`), python3 + Pillow, curl, and
`sips` (macOS) or `dwebp`.
