import type { Locator, Page } from '@playwright/test';
import { test, expect } from '@playwright/test';

/**
 * FEATURE: Mobile sidebar position in apps that build their own Tailwind
 *
 * An app that compiles its own Tailwind loads it after the design system's stylesheet, so its utilities come later in
 * the same layer and win every tie. These tests add such utilities to Studio, then check where the open sidebar lands:
 *   - inside AppShell's frame, the panel and scrim stay in the frame and leave the safe area above it uncovered;
 *   - without a frame, the panel covers the viewport, paints its own background and clears the notch itself.
 */

const SAFE_AREA_TOP_PX = 47;
const LATER_APP_UTILITIES = `@layer utilities {
  .fixed { position: fixed; }
  .absolute { position: absolute; }
  .bg-sidebar { background-color: var(--sidebar); }
}`;
const TRANSPARENT = 'rgba(0, 0, 0, 0)';

async function openSidebarUnderLaterAppUtilities(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: SAFE_AREA_TOP_PX } });
  await page.goto('/agents');
  const trigger = page.getByRole('button', { name: 'Open navigation menu' });
  // Added once Studio has rendered, so the dev server's styles are in and this sheet comes after them.
  await trigger.waitFor();
  await page.addStyleTag({ content: LATER_APP_UTILITIES });
  await trigger.click();
  const sidebar = page.getByRole('dialog', { name: 'Navigation' });
  const panel = sidebar.locator('[data-sidebar-reveal-layer="panel"]');
  await expect(panel).toBeVisible();
  return {
    frame: page.locator('[data-slot="app-shell-frame"]'),
    panel,
    scrim: sidebar.getByRole('button', { name: 'Close navigation menu' }),
  };
}

// The open scrim slides right by the panel's width, so where a layer sits shows in its vertical span.
async function verticalSpanOf(element: Locator) {
  const box = await element.boundingBox();
  return box && { top: box.y, height: box.height };
}

function paintOf(layer: Locator) {
  return layer.evaluate(element => {
    const style = getComputedStyle(element);
    return { backgroundColor: style.backgroundColor, paddingTop: style.paddingTop };
  });
}

test.describe('Mobile sidebar under an app stylesheet loaded later', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test.describe('when the sidebar opens inside AppShell', () => {
    test('fills the frame below the safe area and lets the frame paint behind it', async ({ page }) => {
      const { frame, panel, scrim } = await openSidebarUnderLaterAppUtilities(page);

      const frameSpan = await verticalSpanOf(frame);
      expect(frameSpan?.top).toBe(SAFE_AREA_TOP_PX);
      expect(await verticalSpanOf(panel)).toEqual(frameSpan);
      expect(await verticalSpanOf(scrim)).toEqual(frameSpan);
      expect(await paintOf(panel)).toEqual({ backgroundColor: TRANSPARENT, paddingTop: '0px' });
    });
  });

  test.describe('when the sidebar opens outside any frame', () => {
    test('covers the viewport, paints its background and clears the notch', async ({ page }) => {
      const { frame, panel, scrim } = await openSidebarUnderLaterAppUtilities(page);
      // Studio always renders AppShell, so the frame drops its opt-in to stand for an app without one.
      await frame.evaluate(element => element.removeAttribute('data-sidebar-reveal-container'));

      const viewportSpan = { top: 0, height: 844 };
      expect(await verticalSpanOf(panel)).toEqual(viewportSpan);
      expect(await verticalSpanOf(scrim)).toEqual(viewportSpan);
      const panelPaint = await paintOf(panel);
      expect(panelPaint.backgroundColor).not.toBe(TRANSPARENT);
      expect(panelPaint.paddingTop).toBe(`${SAFE_AREA_TOP_PX}px`);
    });
  });
});
