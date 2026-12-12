/**
 * browser_batch - Run several actions in order in one call
 */

import { createTool } from '@mastra/core/tools';
import type { AgentBrowser } from '../agent-browser';
import { batchInputSchema, MAX_BATCH_STEPS } from '../schemas';
import { BROWSER_TOOLS } from './constants';

export function createBatchTool(browser: AgentBrowser) {
  return createTool({
    id: BROWSER_TOOLS.BATCH,
    description:
      `Run up to ${MAX_BATCH_STEPS} actions (click, type, press, select, hover, scroll, wait, goto) in order in one call. ` +
      'Use it whenever you can plan two or more steps ahead, such as filling several form fields and submitting. ' +
      'Steps run one after another and stop at the first error. If a step moves to a new page, later steps that use refs are skipped, because their refs no longer apply. ' +
      'Returns which steps ran and one snapshot of the page at the end.',
    inputSchema: batchInputSchema,
    execute: async (input, { agent }) => {
      const threadId = agent?.threadId;
      browser.setCurrentThread(threadId);
      await browser.ensureReady();
      return browser.batch(input, threadId);
    },
  });
}
