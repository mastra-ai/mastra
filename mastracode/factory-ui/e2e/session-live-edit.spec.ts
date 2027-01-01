import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { HEAVY, heavySessionHandlers } from './ui/heavy-session';
import { editEvents, editLands, EDITED_FILE, liveEditSession, TYPED, typeMore } from './ui/live-edit-session';
import { server } from './ui/msw-server';
import { relayToFixture } from './ui/relay-to-fixture';
import { serveSessionStream } from './ui/session-stream';

const TYPED_SO_FAR = TYPED.slice(0, TYPED.indexOf('schema?.parse') + 'schema?.par'.length);
const REST = TYPED.slice(TYPED_SO_FAR.length);

let stream: Awaited<ReturnType<typeof serveSessionStream>>;

/** Opens the workspace of a session whose agent is halfway through an edit. */
async function openWorkspace(page: Page) {
  await page.goto(`/factories/${HEAVY.factoryId}/workspaces/${HEAVY.sessionId}/threads/${HEAVY.threadId}`);
  const toggle = page.getByRole('button', { name: 'Session panel' });
  if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click();
  const panel = page
    .getByTestId('workspace-files-card')
    .and(page.locator(':not([inert])'))
    .or(page.getByRole('dialog'));
  // A run keeps the sandbox awake, so the overview reads the changes by itself.
  await panel.getByRole('button', { name: /^Changes(,|$)/ }).click();
  const file = panel.getByRole('region', { name: 'Workspace file viewer' });
  await expect(file).toBeVisible();
  return { panel, file };
}

test.describe('Session workspace while the agent edits', () => {
  test.use({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
  test.beforeAll(() => server.listen({ onUnhandledRequest: 'bypass' }));
  test.afterAll(() => server.close());

  test.beforeEach(async ({ context, baseURL }) => {
    server.use(...liveEditSession(), ...heavySessionHandlers);
    stream = await serveSessionStream(editEvents(TYPED_SO_FAR));
    await relayToFixture(context, baseURL, { sessionStream: stream.url });
  });

  test.afterEach(() => {
    stream.close();
    server.resetHandlers();
  });

  test('writes the edit into its file as it streams, then shows it once when it lands', async ({ page }, testInfo) => {
    const { panel, file } = await openWorkspace(page);
    await expect(page.getByRole('group', { name: 'Editing use-chat.ts' })).toBeVisible();
    await expect(panel.getByRole('treeitem', { name: /use-chat\.ts/, selected: true })).toBeVisible();
    await expect(panel.getByRole('status').getByText('Following Code agent')).toBeVisible();
    await expect(file).toContainText('const result = schema?.par');
    await expect(file).toContainText('setObject(chunk.object as T);');
    await page.screenshot({ path: testInfo.outputPath('editing.png') });

    stream.send(typeMore(REST));
    await expect(file).toContainText(TYPED.split('\n').at(-1)!.trim());

    server.use(...liveEditSession({ replaced: TYPED }));
    stream.send(...editLands(TYPED));
    await expect(file).not.toContainText('setObject(chunk.object as T);');
    await expect(file.getByText('const result = schema?.parse')).toHaveCount(1);
    await page.screenshot({ path: testInfo.outputPath('landed.png') });
  });

  test('leaves the reader where they scroll to, and goes back to the edit on Follow', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 480 });
    const { panel, file } = await openWorkspace(page);
    const typing = file.getByText('const result = schema?.par');
    const firstLine = file.getByText("from 'react'");
    await expect(typing).toBeInViewport();
    await expect(firstLine).not.toBeInViewport();

    await file.hover();
    await page.mouse.wheel(0, -2000);
    await expect(panel.getByText('Code agent is working')).toBeVisible();
    await expect(firstLine).toBeInViewport();
    stream.send(typeMore(REST));
    await expect(file).toContainText(TYPED.split('\n').at(-1)!.trim());
    await expect(firstLine).toBeInViewport();

    await panel.getByRole('button', { name: 'Follow', exact: true }).click();
    await expect(typing).toBeInViewport();
  });

  test('shows the file the reader picks until they follow the agent again', async ({ page }) => {
    const { panel, file } = await openWorkspace(page);
    await panel.getByRole('treeitem', { name: /partial-object\.ts/ }).click();
    await expect(file).toContainText('partial-object.ts');
    stream.send(typeMore(REST));
    await expect(panel.getByRole('treeitem', { name: /partial-object\.ts/, selected: true })).toBeVisible();

    await panel.getByRole('button', { name: 'Follow', exact: true }).click();
    await expect(file).toContainText('const result = schema?.parse');
    await expect(panel.getByRole('treeitem', { name: /use-chat\.ts/, selected: true })).toBeVisible();
  });

  test('puts the edited file over the tree on a phone, one step from each other', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { panel, file } = await openWorkspace(page);
    await expect(file.getByText('const result = schema?.par')).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath('phone.png') });

    await panel.getByRole('button', { name: 'Back to files' }).click();
    await expect(file).toHaveCount(0);
    const row = panel.getByRole('treeitem', { name: new RegExp(EDITED_FILE.split('/').at(-1)!) });
    await expect(row).toBeInViewport();
  });
});
