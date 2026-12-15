import { expect, test } from '@playwright/test';

declare global {
  interface Window {
    __STORYBOOK_ADDONS_CHANNEL__: { on(event: string, listener: (event: ActionEvent) => void): void };
    actionEvents: ActionEvent['data'][];
  }
}

/** What the Actions panel receives from `action(name)(...args)` in the story. */
interface ActionEvent {
  data: { name: string; args: unknown };
}

// A developer opens the greeting story: the app loads from source into the story's iframe (served by the
// `mastra-mcp-app-pages` middleware), asks the host for its greeting (`tools/call` over the `AppBridge`, answered by
// the story's `getGreeting` handler), and its "Say hi back" button sends a `ui/message` the host logs to the
// Actions panel. Breaking the middleware, the bridge or the story's host wiring fails one of these steps.
test('the greeting story shows the server greeting and sends the reply to the host', async ({ page }) => {
  await page.goto('/?path=/story/apps-greeting--greets');
  const app = page.frameLocator('#storybook-preview-iframe').frameLocator('iframe[title="MCP App: greeting"]');

  // The text comes from the story's `getGreeting` handler, so it shows only once the tool call round trips.
  // The first start pre-bundles the apps' dependencies, which can take a while.
  await expect(app.getByText('Hello, Ada, from the server!')).toBeVisible({ timeout: 60_000 });

  await page.evaluate(() => {
    window.actionEvents = [];
    window.__STORYBOOK_ADDONS_CHANNEL__.on('storybook/actions/action-event', ({ data }) => {
      window.actionEvents.push(data);
    });
  });
  await app.getByRole('button', { name: 'Say hi back' }).click();

  await expect
    .poll(() => page.evaluate(() => window.actionEvents.filter(({ name }) => name === 'sendMessage')))
    .toEqual([{ name: 'sendMessage', args: { role: 'user', content: [{ type: 'text', text: 'Ada says hi back!' }] } }]);
});
