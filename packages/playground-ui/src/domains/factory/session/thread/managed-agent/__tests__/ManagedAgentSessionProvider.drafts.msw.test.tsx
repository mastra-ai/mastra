// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import '@/test/inert-resize-observer';
import { usePersonalModelDefaults } from '@mastra/react/hooks/factory';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IDBObjectStore } from 'fake-indexeddb';
import { deleteDB, openDB } from 'idb';
import { http, HttpResponse } from 'msw';
import { forwardRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SessionView } from '../../chat/components/SessionView';
import { SessionHostContext } from '../../chat/context/SessionHostContext';
import type { SessionHost, SessionLinkProps, SessionViewer } from '../../chat/context/SessionHostContext';
import { startPromptHandoff } from '../../chat/hooks/useHandoffPrompt';
import { OverlaysProvider } from '../../chat/overlays';
import { ManagedAgentSessionProvider } from '../ManagedAgentSessionProvider';
import { noMemoryThreads, notesThread } from './fixtures/memory-threads';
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

function sessionHost(threadId: string, viewer: SessionViewer | undefined, state: unknown): SessionHost {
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
      viewer,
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

/** `sendHeldUntil` keeps a send in flight, as a slow network would, until it settles. */
function serveAgent({ sendFails = false, sendHeldUntil = Promise.resolve() } = {}) {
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
      await sendHeldUntil;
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
    http.get(`${TEST_BASE_URL}/api/memory/threads`, () => HttpResponse.json(noMemoryThreads)),
    http.get(`${TEST_BASE_URL}/api/memory/threads/:threadId`, ({ params }) =>
      HttpResponse.json(notesThread(String(params.threadId), RESOURCE)),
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

const signedIn = (userId: string): SessionViewer => ({ authEnabled: true, user: { userId } });

/** Opens a session as a page load would, without waiting for the composer to read any saved draft. */
async function renderSession({
  threadId,
  newThread = false,
  viewer = signedIn('user-a'),
  state = null,
}: {
  threadId: string;
  newThread?: boolean;
  /** `null` while the host has not read who is signed in yet. */
  viewer?: SessionViewer | null;
  state?: unknown;
}) {
  const host = sessionHost(threadId, viewer ?? undefined, state);
  const session = (shownHost: SessionHost) => (
    <SessionHostContext.Provider value={shownHost}>
      <SidebarProvider>
        <OverlaysProvider>
          <HostedSession threadId={threadId} newThread={newThread} />
        </OverlaysProvider>
      </SidebarProvider>
    </SessionHostContext.Provider>
  );
  const view = renderWithProviders(session(host));
  const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole('textbox');
  return {
    composer,
    close: view.unmount,
    /** The host learns who is signed in while the session stays open. */
    showViewer: (shownViewer: SessionViewer) =>
      view.rerender(session({ ...host, data: { ...host.data, viewer: shownViewer } })),
  };
}

async function waitForComposer(composer: HTMLElement) {
  await waitFor(() => {
    expect(composer.getAttribute('aria-disabled')).not.toBe('true');
    expect(composer.hasAttribute('readonly')).toBe(false);
  });
}

/** Opens a session as a page load would, and waits for the composer to have read any saved draft. */
async function openSession(options: Parameters<typeof renderSession>[0]) {
  const session = await renderSession(options);
  await waitForComposer(session.composer);
  return session;
}

/** Holds every saved draft read and write, as a slow disk would, until the returned release is called. */
async function holdDraftStorage() {
  const db = await openDB('mastra-composer-drafts', 3);
  const tx = db.transaction('drafts', 'readwrite');
  let held = true;
  const holding = (async () => {
    while (held) await tx.store.count();
    await tx.done;
    db.close();
  })();
  return async () => {
    held = false;
    await holding;
  };
}

/** The tab lets go of an interrupted send's copy once the composer saved its text; a reload before then may add it. */
async function waitForSavedGiveBack(threadId: string) {
  await waitFor(() => expect(sessionStorage.getItem(`factory-pending-handoff:${threadId}`)).toBeNull());
}

/**
 * Gives back a send that failed before the host knew who is signed in, over a saved "Saved", and fails the save
 * that merges the two as full storage would, either once or for every save from then on.
 */
async function giveBackUnsaved(saves: 'fail once' | 'keep failing') {
  const user = userEvent.setup();
  serveAgent({ sendFails: true });
  const earlier = await openSession({ threadId: 'thread-1' });
  await user.type(earlier.composer, 'Saved');
  earlier.close();

  const handoff = startPromptHandoff('thread-1', 'Plan the launch', { modelSelection: { kind: 'default' } });
  const failed = await openSession({ threadId: 'thread-1', state: handoff, viewer: null });
  await screen.findByDisplayValue('Plan the launch');
  const put = vi.spyOn(IDBObjectStore.prototype, 'put');
  const full = () => {
    throw new DOMException('Full', 'QuotaExceededError');
  };
  if (saves === 'fail once') put.mockImplementationOnce(full);
  else put.mockImplementation(full);
  failed.showViewer(signedIn('user-a'));
  const region = screen.getByRole('region', { name: 'Thread composer' });
  expect((await within(region).findByRole('alert')).textContent).toBe('Draft could not be saved locally.');
  expect(failed.composer).toHaveProperty('value', 'Saved\n\nPlan the launch');
  expect(sessionStorage.getItem('factory-pending-handoff:thread-1')).not.toBeNull();
  return failed;
}

/** Reopens the thread while the closed composer's save is held, and lets the save go once the tab gave its copy back. */
async function reopenDuringRetry(failed: { close: () => void }) {
  const release = await holdDraftStorage();
  failed.close();
  const reopened = await renderSession({ threadId: 'thread-1' });
  try {
    await screen.findByText('The previous message may not have been sent. Check the transcript before retrying.');
  } finally {
    await release();
  }
  await waitForComposer(reopened.composer);
  return reopened;
}

afterEach(async () => {
  // An open session saves its text as it unmounts, so it goes before the store is emptied.
  cleanup();
  vi.restoreAllMocks();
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

  it('gives back a failed send once, so an edit to it survives every reload', async () => {
    const user = userEvent.setup();
    serveAgent({ sendFails: true });
    const handoff = startPromptHandoff('thread-1', 'Plan the launch', { modelSelection: { kind: 'default' } });
    const failed = await openSession({ threadId: 'thread-1', state: handoff });
    await user.type(await screen.findByDisplayValue('Plan the launch'), ' tomorrow');
    await waitForSavedGiveBack('thread-1');
    failed.close();

    for (const reload of ['first', 'second']) {
      const reloaded = await openSession({ threadId: 'thread-1' });
      expect(reloaded.composer, `${reload} reload`).toHaveProperty('value', 'Plan the launch tomorrow');
      reloaded.close();
    }

    sessionStorage.clear();
    const newTab = await openSession({ threadId: 'thread-1' });
    expect(newTab.composer).toHaveProperty('value', 'Plan the launch tomorrow');
  });

  it('gives back a failed send once when the host learns who is signed in after it', async () => {
    serveAgent({ sendFails: true });
    const handoff = startPromptHandoff('thread-1', 'Plan the launch', { modelSelection: { kind: 'default' } });
    const failed = await openSession({ threadId: 'thread-1', state: handoff, viewer: null });
    await screen.findByDisplayValue('Plan the launch');
    failed.showViewer(signedIn('user-a'));
    await waitForComposer(failed.composer);
    await waitForSavedGiveBack('thread-1');
    failed.close();

    for (const reload of ['first', 'second']) {
      const reloaded = await openSession({ threadId: 'thread-1' });
      expect(reloaded.composer, `${reload} reload`).toHaveProperty('value', 'Plan the launch');
      reloaded.close();
    }
  });

  it('lets the tab forget a failed send only once a retried save holds it, so a reload shows it once', async () => {
    const failed = await giveBackUnsaved('fail once');
    failed.close();
    await waitForSavedGiveBack('thread-1');

    for (const reload of ['first', 'second']) {
      const reloaded = await openSession({ threadId: 'thread-1' });
      expect(reloaded.composer, `${reload} reload`).toHaveProperty('value', 'Saved\n\nPlan the launch');
      reloaded.close();
    }
  });

  it('gives back a failed send once when the thread reopens before its retried save lands', async () => {
    const reopened = await reopenDuringRetry(await giveBackUnsaved('fail once'));
    await waitForSavedGiveBack('thread-1');
    expect(reopened.composer).toHaveProperty('value', 'Saved\n\nPlan the launch');
    reopened.close();

    const reloaded = await openSession({ threadId: 'thread-1' });
    expect(reloaded.composer).toHaveProperty('value', 'Saved\n\nPlan the launch');
  });

  it('gives back a failed send once when its retried save fails too, and the tab keeps its copy', async () => {
    const reopened = await reopenDuringRetry(await giveBackUnsaved('keep failing'));
    const region = screen.getByRole('region', { name: 'Thread composer' });
    expect((await within(region).findByRole('alert')).textContent).toBe('Draft could not be saved locally.');
    expect(reopened.composer).toHaveProperty('value', 'Plan the launch\n\nSaved');
    expect(sessionStorage.getItem('factory-pending-handoff:thread-1')).not.toBeNull();
  });

  it('gives back a send that fails after the host learned who is signed in during it', async () => {
    const send = Promise.withResolvers<void>();
    const sent = serveAgent({ sendFails: true, sendHeldUntil: send.promise });
    const handoff = startPromptHandoff('thread-1', 'Plan the launch', { modelSelection: { kind: 'default' } });
    const session = await renderSession({ threadId: 'thread-1', state: handoff, viewer: null });
    await waitFor(() => expect(sent).toHaveLength(1));
    session.showViewer(signedIn('user-a'));
    send.resolve();

    expect(await screen.findByDisplayValue('Plan the launch')).toBe(session.composer);
    await waitForSavedGiveBack('thread-1');
    session.close();
    for (const reload of ['first', 'second']) {
      const reloaded = await openSession({ threadId: 'thread-1' });
      expect(reloaded.composer, `${reload} reload`).toHaveProperty('value', 'Plan the launch');
      reloaded.close();
    }
  });

  it('says when the text is too long to save, and keeps it editable', async () => {
    const user = userEvent.setup();
    serveAgent();
    const session = await openSession({ threadId: 'thread-1' });
    await user.click(session.composer);
    await user.paste('a'.repeat(50_001));

    const region = screen.getByRole('region', { name: 'Thread composer' });
    expect((await within(region).findByRole('alert')).textContent).toBe('Draft text exceeds 50,000 characters.');
    await user.type(session.composer, '{Backspace}');
    expect(session.composer).toHaveProperty('value', 'a'.repeat(50_000));
  });

  it('keeps the text typed before the host knows who is signed in', async () => {
    const user = userEvent.setup();
    serveAgent();
    const session = await openSession({ threadId: 'thread-1', viewer: null });
    await user.type(session.composer, 'Plan the launch');

    session.showViewer(signedIn('user-a'));
    await waitForComposer(session.composer);
    expect(session.composer).toHaveProperty('value', 'Plan the launch');
    session.close();

    const reloaded = await openSession({ threadId: 'thread-1' });
    expect(reloaded.composer).toHaveProperty('value', 'Plan the launch');
    reloaded.showViewer(signedIn('user-b'));
    await waitForComposer(reloaded.composer);
    expect(reloaded.composer).toHaveProperty('value', '');
  });

  it('holds an image back until the saved text is read, so both send together', async () => {
    const user = userEvent.setup();
    const sent = serveAgent();
    const typed = await openSession({ threadId: 'thread-1' });
    await user.type(typed.composer, 'Saved plan');
    typed.close();

    const release = await holdDraftStorage();
    const restoring = await renderSession({ threadId: 'thread-1' });
    try {
      await waitFor(() => expect(restoring.composer.getAttribute('aria-disabled')).not.toBe('true'));
      await user.upload(
        screen.getByLabelText('Photos', { selector: 'input' }),
        new File(['png'], 'launch.png', { type: 'image/png' }),
      );
      await screen.findByText('launch.png');
      await user.click(screen.getByRole('button', { name: 'Send message' }));
    } finally {
      await release();
    }
    await waitFor(() => expect(restoring.composer).toHaveProperty('value', 'Saved plan'));
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toContain('Saved plan');
  });

  it("does not show one person's draft to another on the same browser", async () => {
    const user = userEvent.setup();
    serveAgent();
    const own = await openSession({ threadId: 'draft-1', newThread: true, viewer: signedIn('user-a') });
    await user.type(own.composer, 'Private plan');
    own.close();

    const other = await openSession({ threadId: 'draft-1', newThread: true, viewer: signedIn('user-b') });
    expect(other.composer).toHaveProperty('value', '');
    other.close();

    const ownAgain = await openSession({ threadId: 'draft-1', newThread: true, viewer: signedIn('user-a') });
    expect(ownAgain.composer).toHaveProperty('value', 'Private plan');
  });
});
