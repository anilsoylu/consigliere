"""Grid of all PNGs in a directory -> <dir>/contact-sheet.png.
python3 -I contact_sheet.py <dir> [--height 520] [--cols 8]"""
import argparse, glob, os
from PIL import Image, ImageDraw

ap = argparse.ArgumentParser()
ap.add_argument('dir'); ap.add_argument('--height', type=int, default=520); ap.add_argument('--cols', type=int, default=8)
a = ap.parse_args()
files = [f for f in sorted(glob.glob(os.path.join(a.dir, '*.png'))) if os.path.basename(f) != 'contact-sheet.png']
if not files: raise SystemExit('no PNGs in ' + a.dir)
gap, label = 16, 22
tiles = []
for f in files:
    im = Image.open(f).convert('RGB')
    tiles.append((os.path.splitext(os.path.basename(f))[0], im.resize((max(1, round(im.width * a.height / im.height)), a.height), Image.LANCZOS)))
rows = [tiles[i:i + a.cols] for i in range(0, len(tiles), a.cols)]
rw = [sum(t[1].width for t in r) + gap * (len(r) + 1) for r in rows]
W = max(rw); H = len(rows) * (a.height + label + gap) + gap
sheet = Image.new('RGB', (W, H), (24, 26, 34)); d = ImageDraw.Draw(sheet)
y = gap
for r in rows:
    x = gap
    for name, im in r:
        sheet.paste(im, (x, y + label)); d.text((x, y + 5), name, fill=(200, 205, 220)); x += im.width + gap
    y += a.height + label + gap
out = os.path.join(a.dir, 'contact-sheet.png'); sheet.save(out); print('wrote', out, sheet.size)
