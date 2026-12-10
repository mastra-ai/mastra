import type { SuggestNextPromptResponse } from '@mastra/client-js';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';

import { server } from '../../../../../../e2e/ui/msw-server';
import { TEST_BASE_URL } from '../../../../../../e2e/ui/render';
import { releaseSession, renderThread, stubPreparingSession } from './composer-session-test-fixture';
import type { PreparingSession } from './composer-session-test-fixture';

const SUGGESTION = 'Run the tests again';

/** Answers the session's suggestion route the way the server does, and counts the requests. */
function serveSuggestion(suggestion: SuggestNextPromptResponse['suggestion']) {
  const requests: string[] = [];
  server.use(
    http.post(`${TEST_BASE_URL}/api/agent-controller/code/sessions/:sessionId/prompt-suggestion`, ({ params }) => {
      requests.push(String(params.sessionId));
      return HttpResponse.json<SuggestNextPromptResponse>({ suggestion });
    }),
  );
  return requests;
}

/** Runs one turn of the agent, as the session stream reports it. */
async function runTurn(session: PreparingSession) {
  await session.emit({ type: 'agent_start' });
  await screen.findByRole('button', { name: 'Abort' });
  await session.emit({ type: 'agent_end' });
}

async function renderOpenedThread() {
  const session = stubPreparingSession({ autoAgentEnd: false });
  const { client } = renderThread();
  await releaseSession(session.finishWorkspace, client);
  const composer = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
  return { session, composer };
}

describe('Composer prompt suggestion', () => {
  it("shows the session's guess at the next message once a turn ends, and Tab puts it in the draft without sending", async () => {
    const requests = serveSuggestion({ text: SUGGESTION, afterMessageId: 'reply-1' });
    const user = userEvent.setup();
    const { session, composer } = await renderOpenedThread();
    expect(requests).toEqual([]);

    await runTurn(session);

    await waitFor(() => expect(composer).toHaveAttribute('placeholder', SUGGESTION));
    expect(requests).toHaveLength(1);

    await user.click(composer);
    await user.tab();

    expect(composer).toHaveValue(SUGGESTION);
    expect(composer).toHaveFocus();
    expect(session.posted).toEqual([]);
  });

  it('drops the guess as soon as the next run starts', async () => {
    serveSuggestion({ text: SUGGESTION, afterMessageId: 'reply-1' });
    const { session, composer } = await renderOpenedThread();
    await runTurn(session);
    await waitFor(() => expect(composer).toHaveAttribute('placeholder', SUGGESTION));

    await session.emit({ type: 'agent_start' });

    await waitFor(() => expect(composer).toHaveAttribute('placeholder', 'Steer the agent'));
  });

  it('keeps its own placeholder when the agent has no guess', async () => {
    const requests = serveSuggestion(null);
    const { session, composer } = await renderOpenedThread();

    await runTurn(session);

    await waitFor(() => expect(requests).toHaveLength(1));
    expect(composer).toHaveAttribute('placeholder', 'Ask Mastra Code');
  });
});
