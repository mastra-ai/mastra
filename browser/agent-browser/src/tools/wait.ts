/**
 * browser_wait - Wait for an element or condition
 */
import { createTool } from '@mastra/core/tools';
import type { AgentBrowser } from '../agent-browser';
import { waitInputSchema } from '../schemas';
import { BROWSER_TOOLS } from './constants';
export function createWaitTool(browser: AgentBrowser) {
  return createTool({
    id: BROWSER_TOOLS.WAIT,
    description:
      'Wait for an element to appear, disappear, or reach a state. With no ref and no timeout, waits for the page to finish loading (up to 5s). ' +
      'Prefer passing waitUntil to the action that navigates instead of a separate wait.',
    inputSchema: waitInputSchema,
    execute: async (input, { agent }) => {
      const threadId = agent?.threadId;
      browser.setCurrentThread(threadId);
      await browser.ensureReady();
      return browser.withSnapshot(await browser.wait(input, threadId), threadId);
    },
  });
}
