/**
 * A PDF attachment must not force a blocking observation because of its file size.
 *
 * OM used to estimate PDFs at bytes / 4, so a one-page 1 MB drawing counted as ~260K tokens.
 * With a 30K message threshold, every turn that carried such a PDF sync-observed and the PDF
 * left the context window. Providers bill PDFs per page, so a one-page PDF is ~1.3K tokens.
 */

import type { MastraDBMessage } from '@mastra/core/agent';
import { MessageList } from '@mastra/core/agent';
import { InMemoryMemory, InMemoryDB } from '@mastra/core/storage';
import { describe, it, expect, vi } from 'vitest';

import { ObservationalMemory } from '../observational-memory';
import { buildPdf } from './pdf-fixture';

const resourceId = 'resource-pdf';
const MB = 1024 * 1024;

async function setup(threadId: string) {
  const storage = new InMemoryMemory({ db: new InMemoryDB() });
  await storage.saveThread({
    thread: { id: threadId, resourceId, title: 'thread', createdAt: new Date(), updatedAt: new Date() },
  });

  const om = new ObservationalMemory({
    storage,
    scope: 'thread',
    observation: { model: 'openai/gpt-5' as any, messageTokens: 30_000 },
    reflection: { model: 'openai/gpt-5' as any, observationTokens: 50_000 },
  });

  const observerCall = vi.spyOn(om.observer, 'call').mockResolvedValue({
    observations: '* user shared a drawing',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  } as any);

  return { om, observerCall };
}

function pdfUserMessage(threadId: string, pages: number, sizeBytes: number): MastraDBMessage {
  return {
    id: 'pdf-user',
    role: 'user',
    content: {
      format: 2,
      parts: [
        { type: 'text', text: 'What does this drawing show?' },
        {
          type: 'file',
          data: `data:application/pdf;base64,${buildPdf({ pages, sizeBytes }).toString('base64')}`,
          mimeType: 'application/pdf',
          filename: 'drawing.pdf',
        },
      ],
    },
    type: 'text',
    createdAt: new Date(),
    threadId,
    resourceId,
  } as MastraDBMessage;
}

describe('PDF attachments and the observation threshold', () => {
  it.each([
    { name: '1-page 1 MB', sizeBytes: MB },
    { name: '1-page 6 MB', sizeBytes: 6 * MB },
  ])('keeps a $name PDF in context under a 30K threshold', async ({ sizeBytes }) => {
    const threadId = `thread-pdf-${sizeBytes}`;
    const { om, observerCall } = await setup(threadId);
    const messageList = new MessageList({ threadId, resourceId });
    messageList.add(pdfUserMessage(threadId, 1, sizeBytes), 'input');

    const status = await om.getStatus({ threadId, resourceId, messages: messageList.get.all.db() });
    expect(status.pendingTokens).toBeLessThan(5_000);
    expect(status.shouldObserve).toBe(false);

    const turn = om.beginTurn({ threadId, resourceId, messageList });
    await turn.start();
    const ctx = await turn.step(1).prepare();

    expect(observerCall).not.toHaveBeenCalled();
    expect(ctx.observed).toBe(false);
    expect(messageList.get.all.db().map(m => m.id)).toContain('pdf-user');
  });

  it('still counts a long PDF past the threshold by its pages', async () => {
    const threadId = 'thread-pdf-long';
    const { om } = await setup(threadId);
    const messageList = new MessageList({ threadId, resourceId });
    messageList.add(pdfUserMessage(threadId, 30, MB), 'input');

    const status = await om.getStatus({ threadId, resourceId, messages: messageList.get.all.db() });

    expect(status.pendingTokens).toBeGreaterThanOrEqual(30_000);
    expect(status.shouldObserve).toBe(true);
  });
});
