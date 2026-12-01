import { chromium } from '@playwright/test';
const out = process.env.OUT;
const LOG = process.env.LOG_ID;
const RUNBOOK = process.env.RUNBOOK_ID;
const base = 'http://127.0.0.1:5621/knowledge';
const b = await chromium.launch();
const errs = [];
const facts = [];
async function page(name, viewport) {
  const p = await b.newPage({ viewport });
  p.on('pageerror', e => errs.push(`${name}: ${e.message}`));
  p.on('console', m => m.type() === 'error' && !/refresh-events/.test(m.text()) && errs.push(`${name} console: ${m.text()}`));
  p.on('response', r => r.status() >= 400 && errs.push(`${name} response: ${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`));
  return p;
}
const texts = (p, id) => p.getByTestId(id).allTextContents();

// Desktop: open both sequences in the tree.
{
  const p = await page('desktop-tree', { width: 1440, height: 900 });
  await p.goto(base, { waitUntil: 'load' });
  await p.waitForTimeout(5000);
  for (const name of ['Acme team', 'Refund runbook', 'Release log']) {
    const btn = p.getByRole('button', { name: `Expand ${name}` });
    if (await btn.count()) await btn.first().click();
    await p.waitForTimeout(1200);
  }
  facts.push({ tree: { items: await texts(p, 'knowledge-tree-sequence-item'), more: await texts(p, 'knowledge-tree-sequence-more') } });
  await p.screenshot({ path: `${out}/desktop-1-tree-both-open.png` });
  await p.close();
}
// Desktop: a focused sequence in the graph shows its items in the page panel.
for (const [label, id] of [['release-log', LOG], ['refund-runbook', RUNBOOK]]) {
  const p = await page(`desktop-graph-${label}`, { width: 1440, height: 900 });
  await p.goto(`${base}?view=graph&page=${id}`, { waitUntil: 'load' });
  await p.waitForTimeout(5000);
  facts.push({ [label]: { panel: await texts(p, 'knowledge-sequence-card-item') } });
  await p.screenshot({ path: `${out}/desktop-2-graph-${label}.png` });
  await p.close();
}
// Phone: no page panel over the graph, so the card docks under it.
{
  const p = await page('mobile-graph', { width: 390, height: 844 });
  await p.goto(`${base}?view=graph&page=${RUNBOOK}`, { waitUntil: 'load' });
  await p.waitForTimeout(5000);
  facts.push({ mobileCard: await texts(p, 'knowledge-sequence-card-item') });
  await p.screenshot({ path: `${out}/mobile-1-graph-refund-runbook.png` });
  await p.goto(`${base}?view=tree`, { waitUntil: 'load' });
  await p.waitForTimeout(4000);
  for (const name of ['Acme team', 'Release log']) {
    const btn = p.getByRole('button', { name: `Expand ${name}` });
    if (await btn.count()) await btn.first().click();
    await p.waitForTimeout(1200);
  }
  await p.screenshot({ path: `${out}/mobile-2-tree-release-log.png` });
  // N more opens the list on the Page tab.
  await p.getByTestId('knowledge-tree-sequence-more').first().click();
  await p.waitForTimeout(2000);
  facts.push({ afterMore: p.url() });
  await p.screenshot({ path: `${out}/mobile-3-open-list.png` });
  await p.close();
}
console.log(JSON.stringify(facts, null, 1));
console.log('errors:', errs.length ? errs.join('\n') : 'none');
await b.close();
