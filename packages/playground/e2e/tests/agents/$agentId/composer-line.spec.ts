import type { Page } from '@playwright/test';
import { test, expect } from '@playwright/test';
import { resetStorage } from '../../__utils__/reset-storage';

/**
 * FEATURE: One-line composer
 * USER STORY: As a user reading a conversation, I want the composer to take one line while my text fits,
 * and to open into a full box only when it no longer does, without the Send button jumping away.
 * BEHAVIOR UNDER TEST: focus keeps one line, a draft too long for the line opens the composer upward,
 * clearing it closes it again, a long draft keeps it open after blur, and Send keeps its place throughout.
 * Studio focuses the input once it can be used, so each test waits for that and blurs it to reach the idle line.
 */

const box = (page: Page) => page.locator('[data-slot="composer-box"]');
const height = async (page: Page) => (await box(page).boundingBox())?.height ?? 0;
const settledHeight = async (page: Page) => {
  await expect
    .poll(() =>
      page
        .locator('[data-slot="composer"]')
        .evaluate(
          root =>
            root
              .getAnimations({ subtree: true })
              .filter(
                animation => animation.playState === 'running' && animation.effect?.getTiming().iterations !== Infinity,
              ).length,
        ),
    )
    .toBe(0);
  return height(page);
};
const gotoIdleComposer = async (page: Page) => {
  await page.goto('/agents/weather-agent/chat/new');
  const input = page.getByPlaceholder('Enter your message');
  await expect(input).toBeFocused();
  await input.blur();
  return { input, idleHeight: await settledHeight(page) };
};
const sendPosition = async (page: Page) => {
  const rect = await page.getByRole('button', { name: 'Send' }).boundingBox();
  return { x: rect?.x ?? 0, y: rect?.y ?? 0 };
};
const expectSamePlace = (actual: { x: number; y: number }, expected: { x: number; y: number }) => {
  expect(Math.abs(actual.x - expected.x)).toBeLessThan(1);
  expect(Math.abs(actual.y - expected.y)).toBeLessThan(1);
};

interface Control {
  name: string;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** Pauses the focus glide at a fraction of its length and reads the toolbar controls a user can see there. */
const freezeGlideAt = (page: Page, fraction: number) =>
  page.locator('[data-slot="composer"]').evaluate((root, fraction): Control[] => {
    const glides = root
      .getAnimations({ subtree: true })
      .filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime ?? Infinity));
    for (const glide of glides) {
      glide.pause();
      glide.currentTime = Number(glide.effect?.getComputedTiming().endTime ?? 0) * fraction;
    }
    const controls = root.querySelectorAll<HTMLElement>(
      '[data-slot="composer-actions-start"] button, [data-slot="composer-actions-end"] button',
    );
    return [...controls]
      .filter(control => {
        const style = getComputedStyle(control);
        return (
          style.visibility !== 'hidden' && Number(style.opacity) > 0.05 && control.getBoundingClientRect().width > 0
        );
      })
      .map(control => {
        const { left, right, top, bottom } = control.getBoundingClientRect();
        return { name: control.getAttribute('aria-label') ?? control.textContent ?? '', left, right, top, bottom };
      });
  }, fraction);
const finishGlide = (page: Page) =>
  page.locator('[data-slot="composer"]').evaluate(root => {
    for (const animation of root.getAnimations({ subtree: true })) {
      if (Number.isFinite(animation.effect?.getComputedTiming().endTime ?? Infinity)) animation.finish();
    }
  });
const overlaps = (controls: Control[]) =>
  controls.flatMap((a, i) =>
    controls
      .slice(i + 1)
      .filter(
        b =>
          Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
          Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1,
      )
      .map(b => `${a.name} / ${b.name}`),
  );
const detailCount = (page: Page) => page.locator('[data-slot="composer-actions-detail"] > *').count();

const LONG_DRAFT =
  'What is the weather in Paris this weekend, and should I pack an umbrella, a warm coat, or sunglasses for the trip?';

test.describe('One-line composer', () => {
  test.afterEach(async () => {
    await resetStorage();
  });

  test.describe('when the user focuses the input and types', () => {
    test('stays one line until the draft no longer fits, then opens upward without moving Send', async ({ page }) => {
      const { input, idleHeight } = await gotoIdleComposer(page);
      const idleSend = await sendPosition(page);

      await input.click();
      expect(await settledHeight(page)).toBe(idleHeight);

      await input.fill('Paris?');
      expect(await settledHeight(page)).toBe(idleHeight);

      await input.fill(LONG_DRAFT);
      await expect.poll(() => height(page)).toBeGreaterThan(idleHeight);
      await settledHeight(page);
      expectSamePlace(await sendPosition(page), idleSend);

      await input.fill('');
      await expect.poll(() => height(page)).toBe(idleHeight);
    });
  });

  test.describe('when the user leaves a long draft behind', () => {
    test('keeps the composer open', async ({ page }) => {
      const { input, idleHeight } = await gotoIdleComposer(page);

      await input.fill(LONG_DRAFT);
      const openHeight = await settledHeight(page);
      expect(openHeight).toBeGreaterThan(idleHeight);

      await input.blur();
      expect(await settledHeight(page)).toBe(openHeight);
    });
  });

  test.describe('when the user focuses and leaves the input', () => {
    test.use({ reducedMotion: 'no-preference' });

    test('slides the toolbar controls aside without drawing one on another', async ({ page }) => {
      const { input } = await gotoIdleComposer(page);
      expect(await detailCount(page)).toBeGreaterThan(0);

      for (const fraction of [0.1, 0.25, 0.5, 0.75, 0.9]) {
        await input.focus();
        expect(overlaps(await freezeGlideAt(page, fraction))).toEqual([]);
        await finishGlide(page);

        await input.blur();
        expect(overlaps(await freezeGlideAt(page, fraction))).toEqual([]);
        await finishGlide(page);
      }
    });

    test('keeps every control in place when the user comes back mid-glide', async ({ page }) => {
      const { input } = await gotoIdleComposer(page);
      await input.focus();
      await settledHeight(page);

      for (const fraction of [0.25, 0.5, 0.75]) {
        await input.blur();
        const before = await freezeGlideAt(page, fraction);
        await input.focus();
        const after = await freezeGlideAt(page, 0);
        for (const control of before) {
          const now = after.find(other => other.name === control.name);
          expect(now, control.name).toBeDefined();
          expect(Math.abs((now?.left ?? 0) - control.left), control.name).toBeLessThan(0.5);
        }
        await finishGlide(page);
        await settledHeight(page);
      }
    });
  });
});
