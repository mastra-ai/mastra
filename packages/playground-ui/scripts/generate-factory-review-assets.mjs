#!/usr/bin/env node
// Renders the Factory review assets (src/domains/factory/review-status/assets) with playground-ui's own fonts in
// Chromium. Playwright comes from the package you run it from, so run it from @internal/playground:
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
const drawing = stripTypeScriptTypes(readFileSync(join(domain, 'merge-risk-badge.ts'), 'utf8'));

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
} finally {
  await browser.close();
  rmSync(scratch, { recursive: true, force: true });
}
