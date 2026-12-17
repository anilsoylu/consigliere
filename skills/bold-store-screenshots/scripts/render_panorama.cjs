// NODE_PATH=$(npm root -g) node render_panorama.cjs <page.html> <out-dir> <frames> [--width 1320 --height 2868]
// Renders the page at frames*width x height, writes panorama.png and slices 01.png..NN.png.
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); if (i < 0) return d; const v = Number(args[i + 1]); args.splice(i, 2); return v; };
const width = opt('--width', 1320), height = opt('--height', 2868);
const [page, outDir, framesArg] = args;
const frames = Number(framesArg);
if (!page || !outDir || !(frames >= 1) || !(width >= 1) || !(height >= 1) || args.length > 3) { console.error('usage: render_panorama.cjs <page.html> <out-dir> <frames> [--width W --height H]'); process.exit(2); }
(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const b = await chromium.launch({ channel: 'chrome', headless: true });
  const p = await b.newPage({ viewport: { width: frames * width, height }, deviceScaleFactor: 1 });
  await p.goto(require('url').pathToFileURL(path.resolve(page)).href);
  await p.evaluate(() => document.fonts.ready);
  await p.evaluate(() => Promise.all([...document.images].map(i => i.complete ? 0 : new Promise(r => { i.onload = i.onerror = r; }))));
  await p.waitForTimeout(500);
  const broken = await p.evaluate(() => [...document.images].filter(i => !i.naturalWidth).map(i => i.src));
  if (broken.length) console.warn('WARNING broken images:', broken);
  await p.screenshot({ path: path.join(outDir, 'panorama.png'), clip: { x: 0, y: 0, width: frames * width, height } });
  for (let i = 0; i < frames; i++)
    await p.screenshot({ path: path.join(outDir, String(i + 1).padStart(2, '0') + '.png'), clip: { x: i * width, y: 0, width, height } });
  await b.close();
  console.log(`rendered ${frames} frame(s) ${width}x${height} -> ${outDir}`);
})().catch(e => { console.error(e); process.exit(1); });
