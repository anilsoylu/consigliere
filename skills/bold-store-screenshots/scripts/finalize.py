"""Flatten NN.png to RGB, assert size, write overview.png and thumbs.png.
python3 finalize.py <out-dir> [--thumb 200] [--width 1320 --height 2868]"""
import argparse, glob, os
from PIL import Image

ap = argparse.ArgumentParser()
ap.add_argument('dir'); ap.add_argument('--thumb', type=int, default=200)
ap.add_argument('--width', type=int, default=1320); ap.add_argument('--height', type=int, default=2868)
a = ap.parse_args()
files = sorted(glob.glob(os.path.join(a.dir, '[0-9][0-9].png')))
if not files: raise SystemExit('no NN.png frames in ' + a.dir)
ims = []
for f in files:
    im = Image.open(f).convert('RGB')
    if im.size != (a.width, a.height): raise SystemExit(f'FAIL {f}: {im.size} != {(a.width, a.height)}')
    im.save(f); ims.append(im)

def strip(w, gap, name):
    h = round(w * a.height / a.width)
    s = Image.new('RGB', (len(ims) * w + (len(ims) + 1) * gap, h + 2 * gap), (24, 26, 34))
    for i, im in enumerate(ims): s.paste(im.resize((w, h), Image.LANCZOS), (gap + i * (w + gap), gap))
    s.save(os.path.join(a.dir, name)); return s.size

gap = 40
w = max(60, (2400 - gap * (len(ims) + 1)) // len(ims))
print('overview.png', strip(w, gap, 'overview.png'))
print('thumbs.png', strip(a.thumb, 12, 'thumbs.png'))
print(f'ok {len(ims)} frames, RGB, {a.width}x{a.height}')
