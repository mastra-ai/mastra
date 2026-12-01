import { chromium } from '@playwright/test';
const out = process.env.OUT;
const b = await chromium.launch();
const errs = [];
async function run(name, viewport, mobile) {
  const p = await b.newPage({ viewport });
  p.on('pageerror', e => errs.push(name + ': ' + e.message));
  await p.goto('http://127.0.0.1:5621/knowledge', { waitUntil: 'load' });
  await p.waitForTimeout(6000);
  await p.screenshot({ path: `${out}/${name}-0-overview.png` });
  for (const [i, label] of [['1', 'Release log'], ['2', 'Refund runbook']]) {
    const el = p.getByText(label, { exact: true }).first();
    await el.click().catch(e => errs.push(name + ' click ' + label + ': ' + e.message));
    await p.waitForTimeout(2000);
    if (mobile) {
      const g = p.getByRole('tab', { name: /graph/i }).or(p.getByRole('button', { name: /graph/i })).first();
      if (await g.count()) { await g.click(); await p.waitForTimeout(1500); }
    }
    await p.screenshot({ path: `${out}/${name}-${i}-${label.toLowerCase().replace(/ /g, '-')}.png` });
  }
  await p.close();
}
await run('desktop', { width: 1440, height: 900 }, false);
await run('mobile', { width: 390, height: 844 }, true);
console.log('errors:', errs.length ? errs.join('\n') : 'none');
await b.close();
