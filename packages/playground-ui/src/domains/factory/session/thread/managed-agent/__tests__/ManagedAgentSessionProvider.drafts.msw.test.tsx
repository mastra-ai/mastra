// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import '@/test/inert-resize-observer';
import { usePersonalModelDefaults } from '@mastra/react/hooks/factory';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { deleteDB } from 'idb';
import { http, HttpResponse } from 'msw';
import { forwardRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SessionView } from '../../chat/components/SessionView';
import { SessionHostContext } from '../../chat/context/SessionHostContext';
import type { SessionHost, SessionLinkProps } from '../../chat/context/SessionHostContext';
import { startPromptHandoff } from '../../chat/hooks/useHandoffPrompt';
import { OverlaysProvider } from '../../chat/overlays';
import { ManagedAgentSessionProvider } from '../ManagedAgentSessionProvider';
import { readThreadDraft } from '@/domains/agents/chat/drafts/thread-draft-storage';
import { SidebarProvider } from '@/ds/components/Sidebar';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

// jsdom has no layout, so it ships no scrollIntoView; the slash-command menu calls it.
Element.prototype.scrollIntoView = () => {};

const AGENT = 'coder';
const RESOURCE = 'user-1';
const AGENT_URL = `${TEST_BASE_URL}/api/agents/${AGENT}`;

const TestLink = forwardRef<HTMLAnchorElement, SessionLinkProps>(function TestLink({ returnHere: _, ...props }, ref) {
  return <a ref={ref} {...props} />;
});

function sessionHost(threadId: string, userId: string, state: unknown): SessionHost {
  return {
    factoryProjectId: undefined,
    sessionId: undefined,
    threadId,
    draftSessionId: undefined,
    routeKind: 'user-thread',
    location: { pathname: `/sessions/${threadId}`, search: '', state },
    LinkComponent: TestLink,
    navigate: vi.fn(),
    links: {
      settings: section => `/settings/${section}`,
      thread: ({ threadId: id }) => `/sessions/${id}`,
      userThread: id => `/sessions/${id}`,
      newUserSession: () => '/sessions/new',
      channelThread: id => `/sessions/${id}`,
      knowledgePage: pageId => `/knowledge/${pageId}`,
      project: projectId => `/projects/${projectId}`,
      card: id => `/cards/${id}`,
      workItemBoard: () => '/board',
    },
    data: {
      viewer: { authEnabled: true, user: { userId } },
      createUserSession: () => Promise.reject(new Error('not used')),
      answerParkedApproval: () => Promise.resolve(),
      onSessionTitleChanged: () => Promise.resolve(),
      invalidateSessions: () => Promise.resolve(),
    },
  };
}

const emptyHistory = `data: ${JSON.stringify({
  type: 'thread-history',
  runId: '',
  from: 'AGENT',
  payload: { messages: [], hasMore: false },
})}\n\n`;

function serveAgent({ sendFails = false } = {}) {
  const sent: string[] = [];
  server.use(
    http.post(
      `${AGENT_URL}/threads/subscribe`,
      () =>
        new HttpResponse(
          new ReadableStream<Uint8Array>({
            start: controller => controller.enqueue(new TextEncoder().encode(emptyHistory)),
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    ),
    http.post(`${AGENT_URL}/send-message`, async ({ request }) => {
      sent.push(JSON.stringify(await request.json()));
      return sendFails
        ? new HttpResponse(null, { status: 500 })
        : HttpResponse.json({ runId: 'run-1', signal: { id: 'signal-1' } });
    }),
    http.post(`${AGENT_URL}/stream`, () => new HttpResponse(null, { status: 500 })),
    http.get(`${TEST_BASE_URL}/web/config/default-model`, () =>
      HttpResponse.json({ modelId: null, thinkingLevel: null, modelPacks: [], defaultModelPackId: null }),
    ),
    http.get(`${AGENT_URL}/threads/:threadId/objective`, () => HttpResponse.json({})),
    http.get(`${TEST_BASE_URL}/web/config/models`, () => HttpResponse.json({ models: [] })),
    http.get(`${TEST_BASE_URL}/api/memory/threads`, () =>
      HttpResponse.json({ threads: [], total: 0, page: 0, perPage: 100, hasMore: false }),
    ),
    http.get(`${TEST_BASE_URL}/api/memory/threads/:threadId`, ({ params }) =>
      HttpResponse.json({ id: params.threadId, title: 'Notes', resourceId: RESOURCE }),
    ),
  );
  return sent;
}

function HostedSession({ threadId, newThread }: { threadId: string; newThread: boolean }) {
  return (
    <ManagedAgentSessionProvider
      agentId={AGENT}
      resourceId={RESOURCE}
      threadId={threadId}
      newThread={newThread}
      baseUrl={TEST_BASE_URL}
      personalDefaults={usePersonalModelDefaults()}
    >
      <SessionView emptyState={<p>No messages yet</p>} />
    </ManagedAgentSessionProvider>
  );
}

/** Opens a session as a page load would, and waits for the composer to have read any saved draft. */
async function openSession({
  threadId,
  newThread = false,
  userId = 'user-a',
  state = null,
}: {
  threadId: string;
  newThread?: boolean;
  userId?: string;
  state?: unknown;
}) {
  const view = renderWithProviders(
    <SessionHostContext.Provider value={sessionHost(threadId, userId, state)}>
      <SidebarProvider>
        <OverlaysProvider>
          <HostedSession threadId={threadId} newThread={newThread} />
        </OverlaysProvider>
      </SidebarProvider>
    </SessionHostContext.Provider>,
  );
  const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole('textbox');
  await waitFor(() => {
    expect(composer.getAttribute('aria-disabled')).not.toBe('true');
    expect(composer.hasAttribute('readonly')).toBe(false);
  });
  return { composer, close: view.unmount };
}

afterEach(async () => {
  await readThreadDraft('__drain__');
  await deleteDB('mastra-composer-drafts');
  sessionStorage.clear();
});

describe('ManagedAgentSessionProvider composer drafts', () => {
  it('gives back the text typed on a draft after a reload, and keeps it once the draft becomes its thread', async () => {
    const user = userEvent.setup();
    serveAgent();
    const draft = await openSession({ threadId: 'draft-1', newThread: true });
    await user.type(draft.composer, 'Plan the launch');
    draft.close();

    const reloaded = await openSession({ threadId: 'draft-1', newThread: true });
    expect(reloaded.composer).toHaveProperty('value', 'Plan the launch');
    reloaded.close();

    const thread = await openSession({ threadId: 'draft-1' });
    expect(thread.composer).toHaveProperty('value', 'Plan the launch');
  });

  it('keeps the text of each draft apart', async () => {
    const user = userEvent.setup();
    serveAgent();
    const first = await openSession({ threadId: 'draft-1', newThread: true });
    await user.type(first.composer, 'First idea');
    first.close();

    const second = await openSession({ threadId: 'draft-2', newThread: true });
    expect(second.composer).toHaveProperty('value', '');
    await user.type(second.composer, 'Second idea');
    second.close();

    const firstAgain = await openSession({ threadId: 'draft-1', newThread: true });
    expect(firstAgain.composer).toHaveProperty('value', 'First idea');
    firstAgain.close();
    const secondAgain = await openSession({ threadId: 'draft-2', newThread: true });
    expect(secondAgain.composer).toHaveProperty('value', 'Second idea');
  });

  it('forgets the text once the message is sent', async () => {
    const user = userEvent.setup();
    const sent = serveAgent();
    const typed = await openSession({ threadId: 'thread-1' });
    await user.type(typed.composer, 'Hello there');
    typed.close();

    const reloaded = await openSession({ threadId: 'thread-1' });
    expect(reloaded.composer).toHaveProperty('value', 'Hello there');
    await user.type(reloaded.composer, '{Enter}');
    await waitFor(() => expect(sent).toHaveLength(1));
    reloaded.close();

    const afterSend = await openSession({ threadId: 'thread-1' });
    expect(afterSend.composer).toHaveProperty('value', '');
  });

  it('saves the text a failed send gives back, without doubling it on a reload', async () => {
    serveAgent({ sendFails: true });
    const handoff = startPromptHandoff('thread-1', 'Plan the launch', { modelSelection: { kind: 'default' } });
    const failed = await openSession({ threadId: 'thread-1', state: handoff });
    await screen.findByDisplayValue('Plan the launch');
    failed.close();

    // The tab still holds the interrupted send, which gives its text back too.
    const reloaded = await openSession({ threadId: 'thread-1' });
    await screen.findByText(/The previous message may not have been sent/);
    expect(reloaded.composer).toHaveProperty('value', 'Plan the launch');
    reloaded.close();

    sessionStorage.clear();
    const newTab = await openSession({ threadId: 'thread-1' });
    expect(newTab.composer).toHaveProperty('value', 'Plan the launch');
  });

  it("does not show one person's draft to another on the same browser", async () => {
    const user = userEvent.setup();
    serveAgent();
    const own = await openSession({ threadId: 'draft-1', newThread: true, userId: 'user-a' });
    await user.type(own.composer, 'Private plan');
    own.close();

    const other = await openSession({ threadId: 'draft-1', newThread: true, userId: 'user-b' });
    expect(other.composer).toHaveProperty('value', '');
    other.close();

    const ownAgain = await openSession({ threadId: 'draft-1', newThread: true, userId: 'user-a' });
    expect(ownAgain.composer).toHaveProperty('value', 'Private plan');
  });
});
