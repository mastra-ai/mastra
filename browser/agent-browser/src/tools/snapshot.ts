/**
 * browser_snapshot - Get accessibility tree snapshot
 */
import { createTool } from '@mastra/core/tools';
import type { AgentBrowser } from '../agent-browser';
import { snapshotInputSchema } from '../schemas';
import { BROWSER_TOOLS } from './constants';
export function createSnapshotTool(browser: AgentBrowser) {
  return createTool({
    id: BROWSER_TOOLS.SNAPSHOT,
    description:
      'Get accessibility tree snapshot of the page. Returns text-based representation with element refs like @e1, @e2 for targeting. ' +
      'Action tools already return a fresh snapshot of interactive elements, so call this for the first look at a page, for the full tree (interactiveOnly: false), or when the page may have changed on its own.',
    inputSchema: snapshotInputSchema,
    execute: async (input, { agent }) => {
      const threadId = agent?.threadId;
      browser.setCurrentThread(threadId);
      await browser.ensureReady();
      return browser.snapshot(input, threadId);
    },
  });
}
