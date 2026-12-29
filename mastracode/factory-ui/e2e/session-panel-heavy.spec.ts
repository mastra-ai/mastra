import { expect, test } from '@playwright/test';
import type { BrowserContext, Locator, Page } from '@playwright/test';
import { http, HttpResponse } from 'msw';

import { HEAVY, heavySessionHandlers } from './ui/heavy-session';
import { server } from './ui/msw-server';

const CHANGES = /^Changes(,|$)/;

async function boxOf(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error('not on screen');
  return box;
}

async function openPanel(
  page: Page,
  path = `/factories/${HEAVY.factoryId}/workspaces/${HEAVY.sessionId}/threads/${HEAVY.threadId}`,
) {
  await page.goto(path);
  const toggle = page.getByRole('button', { name: 'Session panel' });
  if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  const panel = page.getByTestId('workspace-files-card');
  await expect(panel.getByRole('region', { name: 'Card', exact: true })).toBeVisible();
  return panel;
}

/** The panel's cards, wherever they show: docked beside the conversation, or in the popover over it. */
async function openCards(page: Page) {
  await page.goto(`/factories/${HEAVY.factoryId}/workspaces/${HEAVY.sessionId}/threads/${HEAVY.threadId}`);
  const toggle = page.getByRole('button', { name: 'Session panel' });
  if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click();
  const docked = page.getByTestId('workspace-files-card').and(page.locator(':not([inert])'));
  const cards = docked.or(page.getByRole('dialog'));
  await expect(cards.getByRole('region', { name: 'Phases' })).toBeVisible();
  await transitionsEnd(page);
  return cards;
}

/** The panel docked by itself reads the changes only when asked; the button then opens them. */
async function openChanges(panel: Locator) {
  await panel.getByRole('button', { name: 'Show changes' }).click();
  await panel.getByRole('button', { name: CHANGES }).click();
}

function transitionsEnd(page: Page) {
  return page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter(glide => glide instanceof CSSTransition)
        .map(glide => glide.finished.catch(() => undefined)),
    ),
  );
}

/** `DOCK_MIN_REM`, read from the geometry the layout sets on the page: importing the constant loads playground-ui's CSS into Node. */
function dockMinPx(page: Page) {
  return page.evaluate(() => {
    const geometry = document.querySelector<HTMLElement>('[style*="--workspace-card-min"]');
    if (!geometry) throw new Error('no thread geometry on the page');
    const rem = (name: string) => parseFloat(geometry.style.getPropertyValue(name));
    const total =
      rem('--thread-column') + 2 * rem('--thread-gutter') + 2 * rem('--thread-edge') + rem('--workspace-card-min');
    return total * parseFloat(getComputedStyle(document.documentElement).fontSize);
  });
}

/** Leaves only playground-ui's own stylesheets able to register the panel's properties, as in a host that registers nothing. */
function dropHostRegistrations(page: Page) {
  return page.evaluate(() => {
    for (const sheet of Array.from(document.styleSheets)) {
      const source = sheet.ownerNode instanceof HTMLElement ? sheet.ownerNode.dataset.viteDevId : sheet.href;
      if (source?.includes('/playground-ui/')) continue;
      for (let index = sheet.cssRules.length - 1; index >= 0; index--) {
        const rule = sheet.cssRules[index];
        if (rule instanceof CSSPropertyRule && rule.name.startsWith('--panel-')) sheet.deleteRule(index);
      }
    }
  });
}

/** Stops every running transition halfway: a value that cannot interpolate already shows its end state there. */
function pauseAtMidpoint(page: Page) {
  return page.evaluate(() => {
    for (const glide of document.getAnimations()) {
      if (!(glide instanceof CSSTransition)) continue;
      glide.pause();
      glide.currentTime = Number(glide.effect?.getComputedTiming().duration) / 2;
    }
  });
}

function relayToFixture(context: BrowserContext, baseURL: string | undefined) {
  return context.route(
    url => url.origin === baseURL && /^\/(web|auth|api)\//.test(url.pathname),
    async route => {
      const request = route.request();
      const response = await fetch(request.url(), { method: request.method() });
      // The fixture's streams never end; left pending, they stay open and idle as in the app.
      if (response.headers.get('content-type')?.startsWith('text/event-stream')) return response.body?.cancel();
      await route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: await response.text(),
      });
    },
  );
}

test.describe('Session panel with a heavy session', () => {
  test.use({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
  test.beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
  test.afterAll(() => server.close());
  test.afterEach(() => server.resetHandlers());

  test.beforeEach(async ({ context, baseURL }) => {
    server.use(...heavySessionHandlers);
    await relayToFixture(context, baseURL);
  });

  test('keeps the title in place across every view, and the conversation clear beside it, as wide as before on the way back', async ({
    page,
  }, testInfo) => {
    const panel = await openPanel(page);
    const title = panel.getByRole('heading', { level: 2 });
    const conversation = page.getByRole('region', { name: 'Thread composer' });
    const before = { title: await boxOf(title), conversation: await boxOf(conversation) };
    const actions = await boxOf(page.getByRole('button', { name: 'Session panel' }));
    const lineHeight = await title.evaluate(heading => parseFloat(getComputedStyle(heading).lineHeight));
    expect(before.title.x + before.title.width).toBeLessThanOrEqual(actions.x);
    expect(before.title.height).toBeLessThanOrEqual(2 * lineHeight);
    await panel.screenshot({ path: testInfo.outputPath('overview.png') });

    await openChanges(panel);
    for (const view of ['Changes', 'Files'] as const) {
      if (view === 'Changes')
        await expect(panel.getByRole('button', { name: /^Renamed .*agent-runner\.ts/ })).toBeVisible();
      if (view === 'Files') {
        await panel.getByRole('button', { name: 'Show files' }).click();
        await expect(panel.getByRole('tree')).toBeVisible();
      }
      await transitionsEnd(page);
      const { y, height } = await boxOf(title);
      expect(y).toBe(before.title.y);
      expect(height).toBeLessThanOrEqual(lineHeight);
      const beside = await boxOf(conversation);
      expect(beside.x + beside.width).toBeLessThan((await boxOf(panel)).x);
      await page.screenshot({ path: testInfo.outputPath(`${view.toLowerCase()}.png`) });
    }
    await panel.getByRole('button', { name: 'Back to overview' }).click();
    await transitionsEnd(page);
    const { x, width } = await boxOf(conversation);
    expect({ x, width }).toEqual({ x: before.conversation.x, width: before.conversation.width });

    const more = panel.getByRole('button', { name: 'Show more' });
    const preview = panel.locator(`[id="${await more.getAttribute('aria-controls')}"]`);
    const collapsed = await boxOf(preview);
    await more.click();
    await expect(panel.getByRole('button', { name: 'Show less' })).toHaveAttribute('aria-expanded', 'true');
    await transitionsEnd(page);
    expect((await boxOf(preview)).height).toBeGreaterThan(collapsed.height * 2);
    await panel.screenshot({ path: testInfo.outputPath('overview-expanded.png') });
  });

  test('covers the chat when expanded, out of reach behind it, and gives it back', async ({ page }, testInfo) => {
    const panel = await openPanel(page);
    await openChanges(panel);
    await transitionsEnd(page);
    const composer = page.getByRole('region', { name: 'Thread composer' });
    const before = { panel: await boxOf(panel), composer: await boxOf(composer) };

    await panel.getByRole('button', { name: 'Expand' }).click();
    await transitionsEnd(page);
    expect((await boxOf(panel)).x).toBeLessThan(before.composer.x);
    const prompt = composer.getByRole('textbox');
    await prompt.focus();
    await expect(prompt).not.toBeFocused();
    await page.screenshot({ path: testInfo.outputPath('expanded.png') });

    await panel.getByRole('button', { name: 'Collapse' }).click();
    await transitionsEnd(page);
    expect(await boxOf(panel)).toEqual(before.panel);
    expect(await boxOf(composer)).toEqual(before.composer);
  });

  for (const { name, width, height } of [
    { name: 'docked', width: 1600, height: 1000 },
    { name: 'docked in a short window', width: 1600, height: 520 },
    { name: 'over the conversation', width: 820, height: 700 },
    { name: 'on a phone', width: 390, height: 844 },
  ]) {
    test(`keeps every card of the panel on screen when the description expands, ${name}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height });
      const cards = await openCards(page);
      await cards.getByRole('button', { name: 'Show more' }).click();
      await transitionsEnd(page);
      await page.screenshot({ path: testInfo.outputPath('expanded.png') });

      const workspace = await boxOf(cards.getByRole('region', { name: 'Workspace', exact: true }));
      const phases = await boxOf(cards.getByRole('region', { name: 'Phases' }));
      expect(workspace.y + workspace.height).toBeLessThan(phases.y);
      expect(phases.y + phases.height).toBeLessThanOrEqual(height);

      // What the first card can't show scrolls inside it, down to its last row, above the cards under it.
      const last = cards.getByRole('region', { name: 'Card activity' }).getByRole('link').last();
      await last.scrollIntoViewIfNeeded();
      const row = await boxOf(last);
      expect(row.y + row.height).toBeLessThanOrEqual(workspace.y);
      // The graph too: where its card had to give way, its axis is a scroll away.
      const moves = cards.getByRole('slider', { name: 'Moves' });
      await moves.evaluate(plot => plot.scrollIntoView({ block: 'end' }));
      const graph = await boxOf(moves);
      expect(graph.y + graph.height).toBeLessThanOrEqual(phases.y + phases.height);
      expect(await boxOf(cards.getByRole('region', { name: 'Phases' }))).toEqual(phases);
    });
  }

  test('folds the phases to one row, and keeps them folded through the changes, which take the whole height', async ({
    page,
  }) => {
    const panel = await openPanel(page);
    const workspace = panel.getByRole('region', { name: 'Workspace', exact: true });
    const phases = panel.getByRole('region', { name: 'Phases' });
    const toggle = phases.getByRole('button', { name: /^Phases/ });
    await toggle.click();
    await expect(phases.getByRole('slider', { name: 'Moves' })).toHaveCount(0);
    await transitionsEnd(page);
    expect((await boxOf(phases)).height).toBe((await boxOf(workspace)).height);

    await openChanges(panel);
    await expect(phases).toBeHidden();
    await expect(workspace).toBeHidden();
    await transitionsEnd(page);
    const track = await boxOf(panel);
    const viewer = await boxOf(panel.getByTestId('workspace-viewer-panel'));
    // Its card's border is all there is between them.
    expect(viewer.height).toBeGreaterThanOrEqual(track.height - 2);

    await panel.getByRole('button', { name: 'Back to overview' }).click();
    await expect(panel.getByRole('button', { name: CHANGES })).toBeFocused();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  test('narrows the panel, never the conversation, while the window narrows after the panel moved', async ({
    page,
  }) => {
    const panel = await openPanel(page);
    const toggle = page.getByRole('button', { name: 'Session panel' });
    await toggle.click();
    await transitionsEnd(page);
    const conversationWidth = (await boxOf(page.locator('[data-slot="chat-shell-column"]').first())).width;
    await toggle.click();
    await transitionsEnd(page);
    const cardWidth = (await boxOf(panel)).width;

    const frames = page.evaluate(
      () =>
        new Promise<(number | undefined)[]>(resolve => {
          const widths: (number | undefined)[] = [];
          const sample = () => {
            widths.push(document.querySelector('[data-slot="chat-shell-column"]')?.getBoundingClientRect().width);
            if (document.documentElement.dataset.drag === 'done') resolve(widths);
            else requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);
        }),
    );
    for (let width = 1600; width >= 1400; width -= 8) await page.setViewportSize({ width, height: 1000 });
    await page.evaluate(() => {
      document.documentElement.dataset.drag = 'done';
    });

    expect(new Set(await frames)).toEqual(new Set([conversationWidth]));
    expect((await boxOf(panel)).width).toBeLessThan(cardWidth);
    await expect(panel).not.toHaveAttribute('inert');
  });

  test('unfolds the panel as smoothly when collapsing the sidebar makes room for it as when clicked open', async ({
    page,
  }) => {
    await openPanel(page);
    const toggle = page.getByRole('button', { name: 'Session panel' });
    const chatWidth = (await boxOf(page.locator('[data-slot="chat-page-header"]').locator('..'))).width;
    const dockMin = await dockMinPx(page);
    await page.setViewportSize({ width: Math.floor(1600 - chatWidth + dockMin) - 40, height: 1000 });
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByTestId('workspace-files-card')).toHaveAttribute('inert');
    await transitionsEnd(page);

    const widths = page.evaluate(
      () =>
        new Promise<number[]>(resolve => {
          const widths: number[] = [];
          const sample = () => {
            const card = document.querySelector<HTMLElement>('[data-testid="workspace-files-card"]');
            const width = card?.getBoundingClientRect().width;
            if (width) widths.push(width);
            if (!card?.inert && widths.length > 10 && widths.slice(-10).every(seen => seen === width)) resolve(widths);
            else requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);
        }),
    );
    await page.getByRole('separator', { name: /^Resize sidebar/ }).focus();
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');

    const unfold = await widths;
    const travel = Math.max(...unfold) - Math.min(...unfold);
    const steps = unfold.slice(1).map((width, frame) => Math.abs(width - (unfold[frame] ?? width)));
    expect(Math.max(...steps)).toBeLessThan(travel / 2);
  });

  test('slides the panel and the conversation together, opening and closing, with only the shared stylesheets', async ({
    page,
  }) => {
    const panel = await openPanel(page);
    await dropHostRegistrations(page);
    const toggle = page.getByRole('button', { name: 'Session panel' });
    const column = page.locator('[data-slot="chat-shell-column"]').first();
    const geometry = async () => ({ track: await boxOf(panel), column: await boxOf(column) });

    await toggle.click();
    await transitionsEnd(page);
    const closed = await geometry();
    await toggle.click();
    await pauseAtMidpoint(page);
    const opening = await geometry();
    await page.evaluate(() => {
      for (const glide of document.getAnimations()) if (glide instanceof CSSTransition) glide.play();
    });
    await transitionsEnd(page);
    const open = await geometry();
    await toggle.click();
    await pauseAtMidpoint(page);
    const closing = await geometry();

    for (const halfway of [opening, closing]) {
      expect(halfway.track.width).toBeGreaterThan(closed.track.width);
      expect(halfway.track.width).toBeLessThan(open.track.width);
      expect(halfway.track.x).toBeGreaterThan(open.track.x);
      expect(halfway.track.x).toBeLessThan(closed.track.x);
      expect(halfway.column.x).toBeGreaterThan(open.column.x);
      expect(halfway.column.x).toBeLessThan(closed.column.x);
    }
  });

  test('keeps the conversation as wide beside the panel under classic scrollbars', async ({ playwright, baseURL }) => {
    const browser = await playwright.chromium.launch({
      ignoreDefaultArgs: ['--hide-scrollbars'],
      args: ['--disable-features=OverlayScrollbar'],
    });
    try {
      const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 1000 } });
      await relayToFixture(context, baseURL);
      const page = await context.newPage();
      await openPanel(page);
      const viewport = page.locator('[data-slot="message-scroller-viewport"]').first();
      expect(await viewport.evaluate(scroller => scroller.offsetWidth - scroller.clientWidth)).toBeGreaterThan(0);
      const column = page.locator('[data-slot="chat-shell-column"]').first();
      const toggle = page.getByRole('button', { name: 'Session panel' });
      await toggle.click();
      await transitionsEnd(page);
      const closedWidth = (await boxOf(column)).width;

      await toggle.click();
      await transitionsEnd(page);

      await expect(page.getByTestId('workspace-files-card')).not.toHaveAttribute('inert');
      expect((await boxOf(column)).width).toBe(closedWidth);
    } finally {
      await browser.close();
    }
  });

  test('finds a file among twelve hundred across checkouts and opens it where the tree keeps it', async ({
    page,
  }, testInfo) => {
    const panel = await openPanel(page);
    await openChanges(panel);
    await panel.getByRole('button', { name: 'Go to file' }).click();
    const finder = panel.getByRole('combobox', { name: 'Go to file' });

    await finder.fill('core agent run');
    const results = panel.getByRole('listbox', { name: 'Files found' });
    await expect(results.getByRole('option').first()).toHaveAccessibleName(/agent-runner\.ts/);
    await page.screenshot({ path: testInfo.outputPath('finder.png') });

    await finder.press('Enter');
    await expect(panel.getByRole('region', { name: 'Workspace file viewer' })).toContainText('export function step0');
    await page.screenshot({ path: testInfo.outputPath('file.png') });

    await expect(finder).toHaveCount(0);
    await expect(panel.getByRole('treeitem', { name: /agent-runner\.ts/, selected: true })).toBeVisible();
  });

  test("keeps a card draft's setup screen clear of the panel, whatever the panel's width", async ({
    page,
  }, testInfo) => {
    server.use(
      http.get('*/web/factory/projects/:factoryId/work-items/:workItemId/session-repository', () =>
        HttpResponse.json({ status: 'resolved', projectRepositoryId: HEAVY.repositoryId, slug: 'mastra-ai/mastra' }),
      ),
    );
    const panel = await openPanel(page, `/factories/${HEAVY.factoryId}/cards/card-c2`);
    await expect(page.getByRole('heading', { name: 'No model available' })).toBeVisible();
    const setup = page.getByText('Chats in this Factory run on your own keys');
    const panelWidths: number[] = [];

    for (const width of [1600, 1400]) {
      await page.setViewportSize({ width, height: 1000 });
      await transitionsEnd(page);
      const text = await boxOf(setup);
      const panelBox = await boxOf(panel);
      expect(text.x + text.width).toBeLessThan(panelBox.x);
      panelWidths.push(panelBox.width);
      await page.screenshot({ path: testInfo.outputPath(`card-draft-setup-${width}.png`) });
    }
    expect(panelWidths[1]).toBeLessThan(panelWidths[0] ?? 0);
  });
});
