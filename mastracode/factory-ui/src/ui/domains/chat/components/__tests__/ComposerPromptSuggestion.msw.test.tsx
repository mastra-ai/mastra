import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { SESSION_ID, releaseSession, renderThread, stubPreparingSession } from './composer-session-test-fixture';
import type { PreparingSession } from './composer-session-test-fixture';

const SUGGESTION = 'Run the tests again';
// The fixture's session thread.
const THREAD_ID = SESSION_ID;

/** Runs one turn of the agent that ends with the reply `replyId`, as the session stream reports it. */
async function runTurn(session: PreparingSession, replyId: string) {
  await session.emit({ type: 'agent_start' });
  await screen.findByRole('button', { name: 'Abort' });
  await session.emit({
    type: 'message_start',
    message: {
      id: replyId,
      role: 'assistant',
      createdAt: new Date('2026-10-07T09:00:00Z'),
      content: { format: 2, parts: [{ type: 'text', text: `Reply ${replyId}` }] },
    },
  });
  await session.emit({ type: 'message_end', id: replyId });
  await session.emit({ type: 'agent_end' });
}

/** The suggestion the session pushes once the agent has written it, after the run. */
function pushSuggestion(session: PreparingSession, afterMessageId: string, text = SUGGESTION) {
  return session.emit({ type: 'prompt_suggestion', threadId: THREAD_ID, text, afterMessageId });
}

async function renderOpenedThread() {
  const session = stubPreparingSession({ autoAgentEnd: false });
  const { client } = renderThread();
  await releaseSession(session.finishWorkspace, client);
  const composer = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
  return { session, composer };
}

describe('Composer prompt suggestion', () => {
  it("shows the session's pushed guess at the next message, and Tab puts it in the draft without sending", async () => {
    const user = userEvent.setup();
    const { session, composer } = await renderOpenedThread();

    await runTurn(session, 'reply-1');
    await pushSuggestion(session, 'reply-1');

    await waitFor(() => expect(composer).toHaveAttribute('placeholder', SUGGESTION));

    await user.click(composer);
    await user.tab();

    expect(composer).toHaveValue(SUGGESTION);
    expect(composer).toHaveFocus();
    expect(session.posted).toEqual([]);
  });

  it('drops the guess as soon as the next run starts', async () => {
    const { session, composer } = await renderOpenedThread();
    await runTurn(session, 'reply-1');
    await pushSuggestion(session, 'reply-1');
    await waitFor(() => expect(composer).toHaveAttribute('placeholder', SUGGESTION));

    await session.emit({ type: 'agent_start' });

    await waitFor(() => expect(composer).toHaveAttribute('placeholder', 'Steer the agent'));
  });

  it('ignores a guess that follows an older reply', async () => {
    const { session, composer } = await renderOpenedThread();
    await runTurn(session, 'reply-1');
    await runTurn(session, 'reply-2');

    await pushSuggestion(session, 'reply-1', 'Stale guess');
    await pushSuggestion(session, 'reply-2');

    await waitFor(() => expect(composer).toHaveAttribute('placeholder', SUGGESTION));
  });

  it('keeps its own placeholder when the session pushes no guess', async () => {
    const { session, composer } = await renderOpenedThread();

    await runTurn(session, 'reply-1');

    await waitFor(() => expect(composer).toHaveAttribute('placeholder', 'Ask Mastra Code'));
  });
});
