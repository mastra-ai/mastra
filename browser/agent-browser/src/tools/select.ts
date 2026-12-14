/**
 * browser_select - Select option from dropdown
 */
import { createTool } from '@mastra/core/tools';
import type { AgentBrowser } from '../agent-browser';
import { selectInputSchema } from '../schemas';
import { BROWSER_TOOLS } from './constants';
export function createSelectTool(browser: AgentBrowser) {
  return createTool({
    id: BROWSER_TOOLS.SELECT,
    description:
      'Select an option from a dropdown by value, label, or index. Pass waitUntil when the selection triggers navigation so the page settles before the next snapshot.',
    inputSchema: selectInputSchema,
    execute: async (input, { agent }) => {
      const threadId = agent?.threadId;
      browser.setCurrentThread(threadId);
      await browser.ensureReady();
      return browser.withSnapshot(await browser.select(input, threadId), threadId);
    },
  });
}
