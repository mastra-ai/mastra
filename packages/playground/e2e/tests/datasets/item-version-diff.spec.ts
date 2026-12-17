import { expect, test } from '@playwright/test';
import { resetStorage, seedDatasetWithItems } from '../__utils__';

const PORT = process.env.E2E_PORT || '4111';
const BASE_URL = `http://localhost:${PORT}`;
const TRANSPARENT = 'rgba(0, 0, 0, 0)';

test.afterEach(async () => {
  await resetStorage();
});

/**
 * FEATURE: Dataset item version diff
 * USER STORY: As a user, I want changed lines marked in red and green so I can see what an edit changed.
 * BEHAVIOR UNDER TEST: A one-line value keeps its highlight, although its only line holds the editor's cursor.
 */
test.describe('Dataset item version diff', () => {
  test.describe('when a one-line value changed between two versions', () => {
    test('highlights the old value and the new value', async ({ page }) => {
      const { id: datasetId, itemIds } = await seedDatasetWithItems(1);
      const itemUrl = `${BASE_URL}/api/datasets/${datasetId}/items/${itemIds[0]}`;
      const update = await fetch(itemUrl, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input: 'Edited input' }),
      });
      expect(update.ok).toBe(true);
      const { history } = (await (await fetch(`${itemUrl}/history`)).json()) as {
        history: { datasetVersion: number }[];
      };
      const versions = history.map(version => version.datasetVersion);

      await page.goto(
        `/datasets/${datasetId}/items/${itemIds[0]}/versions?version=${Math.max(...versions)}&compare=${Math.min(...versions)}&view=diff`,
      );

      const added = page.locator('.cm-line', { hasText: 'Edited input' });
      const removed = page.locator('.cm-line', { hasText: 'Test input 1' });
      await expect(added).not.toHaveCSS('background-color', TRANSPARENT);
      await expect(removed).not.toHaveCSS('background-color', TRANSPARENT);
      expect(await added.evaluate(line => getComputedStyle(line).backgroundColor)).not.toBe(
        await removed.evaluate(line => getComputedStyle(line).backgroundColor),
      );
    });
  });
});
