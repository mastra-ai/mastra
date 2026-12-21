#!/usr/bin/env node
// Renders the Factory review assets (src/domains/factory/review-status/assets) with playground-ui's own fonts in
// Chromium: the merge-risk badges as transparent PNGs, and the reviewing strip as one transparent GIF per GitHub
// theme. Playwright comes from the package you run it from, so run it from @internal/playground:
//   pnpm --filter @internal/playground exec node ../playground-ui/scripts/generate-factory-review-assets.mjs
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const domain = join(root, 'src/domains/factory/review-status');
const assets = join(domain, 'assets');
const fromCwd = createRequire(join(process.cwd(), 'package.json'));
const { chromium } = (() => {
  for (const name of ['@playwright/test', 'playwright']) {
    try {
      return fromCwd(name);
    } catch {}
  }
  throw new Error('Playwright not found: run this from @internal/playground (see the header of this script).');
})();

const font = file => pathToFileURL(join(root, 'fonts', file)).href;
const page = `<!doctype html><meta charset="utf-8"><style>
@font-face { font-family: 'Review Mono'; src: url('${font('commit-mono-latin-400-normal.woff2')}'); font-weight: 400; }
@font-face { font-family: 'Review Mono'; src: url('${font('commit-mono-latin-700-normal.woff2')}'); font-weight: 700; }
@font-face { font-family: 'Review Sans'; src: url('${font('mona-sans-normal.woff2')}'); font-weight: 200 900; }
</style>`;
const scratch = mkdtempSync(join(tmpdir(), 'factory-review-assets-'));
writeFileSync(join(scratch, 'index.html'), page);
const source = file => stripTypeScriptTypes(readFileSync(join(domain, file), 'utf8'));
const drawing = source('merge-risk-badge.ts');
const strip = source('reviewing-strip.ts');

/** Encodes RGBA frames as a looping GIF89a whose background is transparent. GIF transparency is binary, so each
 * pixel is blended against the theme's page colour, snapped to that colour mixed with one ink in 16 steps, and made
 * transparent when it is (nearly) the page colour. Every frame is disposed to transparent before the next. */
function encodeTransparentGif({ width, height, delayCs, frames, background, inks }) {
  const rgb = hex => [16, 8, 0].map(shift => (Number.parseInt(hex.slice(1), 16) >> shift) & 255);
  const page = rgb(background);
  const palette = [page];
  for (const ink of inks.map(rgb)) {
    for (let step = 1; step <= 16; step++)
      palette.push(ink.map((v, c) => Math.round(v * (step / 16) + page[c] * (1 - step / 16))));
  }
  if (palette.length > 256) throw new Error('too many inks for one GIF palette');
  while (palette.length < 256) palette.push([0, 0, 0]);
  const used = inks.length * 16;
  const nearest = new Map();
  const indexOf = (r, g, b) => {
    const key = (r << 16) | (g << 8) | b;
    let best = nearest.get(key);
    if (best !== undefined) return best;
    let distance = Infinity;
    for (let i = 1; i <= used; i++) {
      const [pr, pg, pb] = palette[i];
      const d = 2 * (pr - r) ** 2 + 4 * (pg - g) ** 2 + 3 * (pb - b) ** 2;
      if (d < distance) [distance, best] = [d, i];
    }
    nearest.set(key, best);
    return best;
  };
  const out = [];
  const u16 = value => out.push(value & 0xff, value >> 8);
  out.push(...Buffer.from('GIF89a'));
  u16(width);
  u16(height);
  out.push(0b11110111, 0, 0); // global colour table of 256 entries
  for (const colour of palette) out.push(...colour);
  out.push(0x21, 0xff, 11, ...Buffer.from('NETSCAPE2.0'), 3, 1, 0, 0, 0); // loop forever
  for (const frame of frames) {
    const pixels = new Uint8Array(width * height);
    for (let i = 0; i < pixels.length; i++) {
      const alpha = frame[i * 4 + 3] / 255;
      if (alpha < 0.2) continue;
      const [r, g, b] = [0, 1, 2].map(c => Math.round(frame[i * 4 + c] * alpha + page[c] * (1 - alpha)));
      if (Math.abs(r - page[0]) + Math.abs(g - page[1]) + Math.abs(b - page[2]) < 10) continue;
      pixels[i] = indexOf(r, g, b);
    }
    out.push(0x21, 0xf9, 4, 0b00001001, delayCs & 0xff, delayCs >> 8, 0, 0); // dispose to background, index 0 is transparent
    out.push(0x2c);
    u16(0);
    u16(0);
    u16(width);
    u16(height);
    out.push(0, 8);
    const data = lzw(pixels, 8);
    for (let offset = 0; offset < data.length; offset += 255) {
      const block = data.slice(offset, offset + 255);
      out.push(block.length, ...block);
    }
    out.push(0);
  }
  out.push(0x3b);
  return Buffer.from(out);
}

function lzw(pixels, minCodeSize) {
  const bytes = [];
  let bitBuffer = 0;
  let bitCount = 0;
  const clear = 1 << minCodeSize;
  const end = clear + 1;
  let codeSize = minCodeSize + 1;
  let next = end + 1;
  let table = new Map();
  const emit = code => {
    bitBuffer |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      bytes.push(bitBuffer & 0xff);
      bitBuffer >>>= 8;
      bitCount -= 8;
    }
  };
  emit(clear);
  let prefix = pixels[0];
  for (let i = 1; i < pixels.length; i++) {
    const key = (prefix << 8) | pixels[i];
    const found = table.get(key);
    if (found !== undefined) {
      prefix = found;
      continue;
    }
    emit(prefix);
    if (next === 4096) {
      emit(clear);
      table = new Map();
      codeSize = minCodeSize + 1;
      next = end + 1;
    } else {
      if (next >= 1 << codeSize) codeSize++;
      table.set(key, next++);
    }
    prefix = pixels[i];
  }
  emit(prefix);
  emit(end);
  if (bitCount > 0) bytes.push(bitBuffer & 0xff);
  return bytes;
}

const browser = await chromium.launch();
try {
  const tab = await browser.newPage();
  await tab.goto(pathToFileURL(join(scratch, 'index.html')).href);
  mkdirSync(assets, { recursive: true });
  const badges = await tab.evaluate(async source => {
    const badge = await import(`data:text/javascript;base64,${btoa(unescape(encodeURIComponent(source)))}`);
    await Promise.all(['400 22px', '700 34px'].map(f => document.fonts.load(`${f} 'Review Mono'`)));
    await document.fonts.load("600 30px 'Review Sans'");
    const out = [];
    for (const theme of badge.REVIEW_ASSET_THEMES) {
      for (const level of badge.MERGE_RISK_LEVELS) {
        const canvas = document.createElement('canvas');
        canvas.width = badge.MERGE_RISK_BADGE_SIZE.width;
        canvas.height = badge.MERGE_RISK_BADGE_SIZE.height;
        badge.drawMergeRiskBadge(canvas.getContext('2d'), level, theme, {
          mono: "'Review Mono'",
          sans: "'Review Sans'",
        });
        out.push({ name: `merge-risk-${level}-${theme}.png`, data: canvas.toDataURL('image/png') });
      }
    }
    return out;
  }, drawing);
  for (const { name, data } of badges) {
    writeFileSync(join(assets, name), Buffer.from(data.split(',')[1], 'base64'));
    console.log(`wrote ${name}`);
  }

  const strips = await tab.evaluate(async source => {
    const strip = await import(`data:text/javascript;base64,${btoa(unescape(encodeURIComponent(source)))}`);
    await Promise.all(['400', '700'].map(weight => document.fonts.load(`${weight} 24px 'Review Mono'`)));
    const { width, height } = strip.REVIEWING_STRIP;
    return strip.REVIEWING_STRIP_THEMES.map(theme => {
      const frames = [];
      for (let index = 0; index < strip.reviewingStripFrameCount(); index++) {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        strip.drawReviewingStrip(ctx, index, theme, "'Review Mono'");
        const rgba = new Uint8Array(ctx.getImageData(0, 0, width, height).data.buffer);
        let binary = '';
        for (let i = 0; i < rgba.length; i += 0x8000) binary += String.fromCharCode(...rgba.subarray(i, i + 0x8000));
        frames.push(btoa(binary));
      }
      return {
        theme,
        width,
        height,
        delayCs: Math.round(100 / strip.REVIEWING_STRIP.fps),
        frames,
        background: strip.REVIEWING_STRIP_PALETTES[theme].background,
        inks: strip.reviewingStripInks(theme),
      };
    });
  }, strip);
  for (const { theme, frames, ...rest } of strips) {
    const gif = encodeTransparentGif({ ...rest, frames: frames.map(frame => Buffer.from(frame, 'base64')) });
    const name = `reviewing-${theme}.gif`;
    writeFileSync(join(assets, name), gif);
    console.log(`wrote ${name} (${(gif.length / 1024).toFixed(1)} KB, ${frames.length} frames)`);
  }
} finally {
  await browser.close();
  rmSync(scratch, { recursive: true, force: true });
}
