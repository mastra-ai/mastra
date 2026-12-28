#!/usr/bin/env node
// Renders the pictures Factory links from its pull request reviews (src/domains/factory/review-status/assets) from the
// drawing code next to them: the line factory as animated PNGs and the merge-risk meters as still ones, in GitHub's
// light and dark themes. Playwright comes from the package you run it from, so run it from @internal/playground:
//   pnpm --filter @internal/playground exec node ../playground-ui/scripts/generate-factory-review-assets.mjs
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const factory = join(dirname(fileURLToPath(import.meta.url)), '../src/domains/factory');
const assets = join(factory, 'review-status/assets');
const fromCwd = createRequire(join(process.cwd(), 'package.json'));
const { chromium } = (() => {
  for (const name of ['@playwright/test', 'playwright']) {
    try {
      return fromCwd(name);
    } catch {}
  }
  throw new Error('Playwright not found: run this from @internal/playground (see the header of this script).');
})();

const chunk = (type, data) => {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, data.length + 8)), data.length + 8);
  return out;
};
const uint32 = (...values) => {
  const out = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => out.writeUInt32BE(value, i * 4));
  return out;
};

/**
 * Fully transparent at index 0, then 255 colours: the most used ones exactly, so the inks keep their hue, and the rest
 * placed by k-means over the edge blends.
 */
function buildPalette(frames) {
  const counts = new Map();
  for (const frame of frames) for (const pixel of frame) counts.set(pixel, (counts.get(pixel) ?? 0) + 1);
  counts.delete(0);
  const channels = pixel => [pixel & 255, (pixel >> 8) & 255, (pixel >> 16) & 255, pixel >>> 24];
  const samples = [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([pixel, count]) => [...channels(pixel), Math.sqrt(count)]);
  const distance = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2 + 2 * (a[3] - b[3]) ** 2;
  const exact = 32;
  let centers = samples.slice(0, 255).map(sample => sample.slice(0, 4));
  const nearest = color => {
    let best = 0;
    for (let i = 1; i < centers.length; i++) if (distance(color, centers[i]) < distance(color, centers[best])) best = i;
    return best;
  };
  for (let round = 0; round < 8; round++) {
    const sums = centers.map(() => [0, 0, 0, 0, 0]);
    for (const sample of samples.slice(0, 12_000)) {
      const sum = sums[nearest(sample)];
      for (let c = 0; c < 4; c++) sum[c] += sample[c] * sample[4];
      sum[4] += sample[4];
    }
    centers = centers.map((center, i) =>
      i < exact || !sums[i][4] ? center : sums[i].slice(0, 4).map(v => v / sums[i][4]),
    );
  }
  const indexes = new Map([[0, 0]]);
  for (const pixel of counts.keys()) indexes.set(pixel, nearest(channels(pixel)) + 1);
  return { colors: [[0, 0, 0, 0], ...centers.map(center => center.map(Math.round))], indexOf: p => indexes.get(p) };
}

/**
 * Encodes RGBA frames as an animated PNG: one shared palette, and per frame only the box that changed. A looping one
 * plays forever. The other plays once and stays on its last frame, which is also what viewers without animation show.
 */
function encodeAnimatedPng({ width, height, fps, frames, loop }) {
  // 16 opacity steps are enough for edges and let the palette cover every ink.
  const pixels = frames.map(rgba => {
    const out = new Uint32Array(width * height);
    for (let i = 0; i < out.length; i++) {
      const alpha = Math.round(rgba[i * 4 + 3] / 17) * 17;
      if (alpha) out[i] = (rgba[i * 4] | (rgba[i * 4 + 1] << 8) | (rgba[i * 4 + 2] << 16) | (alpha << 24)) >>> 0;
    }
    return out;
  });
  const palette = buildPalette(pixels);
  const indexed = pixels.map(frame => Uint8Array.from(frame, palette.indexOf));
  const pack = (frame, [x, y, w, h]) => {
    const rows = Buffer.alloc((w + 1) * h); // each row starts with filter type 0
    for (let row = 0; row < h; row++)
      rows.set(frame.subarray((y + row) * width + x, (y + row) * width + x + w), row * (w + 1) + 1);
    return deflateSync(rows, { level: 9 });
  };
  const whole = [0, 0, width, height];
  const steps = [];
  indexed.forEach((frame, i) => {
    if (i === 0) return steps.push({ frame, box: whole, ticks: 1 });
    let [left, top, right, bottom] = [width, height, -1, -1];
    for (let p = 0; p < frame.length; p++) {
      if (frame[p] === indexed[i - 1][p]) continue;
      const [x, y] = [p % width, Math.floor(p / width)];
      [left, top, right, bottom] = [Math.min(left, x), Math.min(top, y), Math.max(right, x), Math.max(bottom, y)];
    }
    if (right < 0) steps.at(-1).ticks++;
    else steps.push({ frame, box: [left, top, right - left + 1, bottom - top + 1], ticks: 1 });
  });
  const header = Buffer.concat([uint32(width, height), Buffer.from([8, 3, 0, 0, 0])]);
  const out = [
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    chunk('IHDR', header),
    chunk('PLTE', Buffer.from(palette.colors.flatMap(color => color.slice(0, 3)))),
    chunk('tRNS', Buffer.from(palette.colors.map(color => color[3]))),
    chunk('acTL', uint32(steps.length, loop ? 0 : 1)),
  ];
  if (!loop) out.push(chunk('IDAT', pack(indexed.at(-1), whole)));
  let sequence = 0;
  steps.forEach(({ frame, box, ticks }, i) => {
    const [x, y, w, h] = box;
    const timing = Buffer.alloc(6); // delay as a fraction, then "leave the frame in place" and "overwrite"
    timing.writeUInt16BE(ticks, 0);
    timing.writeUInt16BE(fps, 2);
    out.push(chunk('fcTL', Buffer.concat([uint32(sequence++, w, h, x, y), timing])));
    const data = pack(frame, box);
    out.push(i === 0 && loop ? chunk('IDAT', data) : chunk('fdAT', Buffer.concat([uint32(sequence++), data])));
  });
  out.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(out);
}

const write = (name, data) => {
  writeFileSync(join(assets, name), data);
  console.log(`wrote ${name} (${(data.length / 1024).toFixed(1)} KB)`);
};

const browser = await chromium.launch();
try {
  const tab = await browser.newPage();
  // Serves the drawing sources to the page as plain modules, so they are the ones that ship and need no build.
  await tab.route('http://factory.test/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
    const body = stripTypeScriptTypes(readFileSync(join(factory, `${path}.ts`), 'utf8'));
    return route.fulfill({ contentType: 'text/javascript', body });
  });
  await tab.goto('http://factory.test/');
  mkdirSync(assets, { recursive: true });

  const meters = await tab.evaluate(async () => {
    const { REVIEW_ASSET_THEMES } = await import('/review-status/review-picture');
    const { drawMergeRiskMeter, MERGE_RISK_LEVELS, MERGE_RISK_METER } = await import('/review-status/merge-risk-meter');
    const { width, height, scale } = MERGE_RISK_METER;
    return MERGE_RISK_LEVELS.flatMap(level =>
      REVIEW_ASSET_THEMES.map(theme => {
        const canvas = Object.assign(document.createElement('canvas'), {
          width: width * scale,
          height: height * scale,
        });
        const ctx = canvas.getContext('2d');
        ctx.scale(scale, scale);
        drawMergeRiskMeter(ctx, level, theme);
        return { name: `merge-risk-${level}-${theme}.png`, data: canvas.toDataURL('image/png').split(',')[1] };
      }),
    );
  });
  for (const { name, data } of meters) write(name, Buffer.from(data, 'base64'));

  const pictures = await tab.evaluate(async () => {
    const { REVIEW_ASSET_THEMES, REVIEW_PICTURE_STATES } = await import('/review-status/review-picture');
    return REVIEW_PICTURE_STATES.flatMap(state => REVIEW_ASSET_THEMES.map(theme => ({ state, theme })));
  });
  for (const { state, theme } of pictures) {
    const { frames, ...size } = await tab.evaluate(
      async ({ state, theme }) => {
        const { drawReviewPicture, REVIEW_PICTURE, reviewPictureFrames } =
          await import('/review-status/review-picture');
        const { width, height, scale, fps } = REVIEW_PICTURE;
        const canvas = Object.assign(document.createElement('canvas'), {
          width: width * scale,
          height: height * scale,
        });
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.scale(scale, scale);
        const frames = reviewPictureFrames(state).map(seconds => {
          drawReviewPicture(ctx, seconds, state, theme);
          const rgba = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
          let binary = '';
          for (let i = 0; i < rgba.length; i += 0x8000) binary += String.fromCharCode(...rgba.subarray(i, i + 0x8000));
          return btoa(binary);
        });
        return { frames, width: canvas.width, height: canvas.height, fps };
      },
      { state, theme },
    );
    const loop = state === 'working';
    const png = encodeAnimatedPng({ ...size, loop, frames: frames.map(frame => Buffer.from(frame, 'base64')) });
    write(`review-${state}-${theme}.png`, png);
  }

  // For readers who ask for reduced motion: a verdict ends on its own, the loop does not. One file for every theme,
  // because GitHub's script for a fixed theme can't choose between two sources that also ask for reduced motion.
  const still = await tab.evaluate(async () => {
    const { drawReviewPicture, REVIEW_PICTURE } = await import('/review-status/review-picture');
    const { width, height, scale } = REVIEW_PICTURE;
    const canvas = Object.assign(document.createElement('canvas'), { width: width * scale, height: height * scale });
    const ctx = canvas.getContext('2d');
    ctx.scale(scale, scale);
    drawReviewPicture(ctx, 0, 'working', 'neutral');
    return canvas.toDataURL('image/png').split(',')[1];
  });
  write('review-working-still.png', Buffer.from(still, 'base64'));
} finally {
  await browser.close();
}
