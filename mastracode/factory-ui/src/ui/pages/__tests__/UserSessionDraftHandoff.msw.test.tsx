import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { startPromptHandoff } from '@mastra/playground-ui/domains/factory/session/thread/chat/hooks/useHandoffPrompt';
import userEvent from '@testing-library/user-event';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { assert, describe, expect, it } from 'vitest';

import { pushableFeedStream } from '../../../../e2e/ui/feed-stream';
import { server } from '../../../../e2e/ui/msw-server';
import { renderWithProviders, TEST_API, TEST_BASE_URL, waitForMutationsIdle } from '../../../../e2e/ui/render';
import { INITIAL_THREAD_MESSAGE_LIMIT, queryKeys } from '../../../api/keys';
import { createQueryClient } from '../../../query-client';
import { createAppRouter, createAppRoutes } from '../../router';
import { deferred } from './fixtures/cardDraft';
import {
  DRAFT_SESSION_ID,
  FACTORY_ID,
  holdLoader,
  OTHER_DRAFT_SESSION_ID,
  stubDraftRoute,
} from './fixtures/draftRoute';

if (typeof globalThis.Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

async function pickModelWithHighThinking(user: UserEvent) {
  const modelPicker = await screen.findByLabelText('Session model');
  await waitFor(() => expect(modelPicker).toHaveTextContent('GPT-4o Mini'));
  await user.click(modelPicker);
  await user.click(await screen.findByRole('option', { name: /GPT-5\.4 Mini/ }));
  await waitFor(() => expect(modelPicker).toBeEnabled());
  if (modelPicker.getAttribute('aria-expanded') !== 'true') await user.click(modelPicker);
  await screen.findByRole('group', { name: /^Thinking: Medium/ });
  const ramp = screen.getByRole('slider', { name: 'Thinking' });
  fireEvent.change(ramp, { target: { value: '3' } });
  fireEvent.keyUp(ramp);
}

async function openDraftWithPendingCreate(failedCreates = 0, boardLoad = Promise.resolve()) {
  const create = deferred();
  server.use(
    pushableFeedStream(FACTORY_ID).handler,
    http.get('*/web/linear/status', () => HttpResponse.json({ enabled: false, connected: false })),
    http.get('*/web/intake/config', () => HttpResponse.json({ config: {} })),
    http.get('*/web/voice/settings', () =>
      HttpResponse.json({ scope: 'user', selected: null, canEdit: true, effective: null, models: [], keys: [] }),
    ),
    http.get('*/web/config/providers/mastra/credits', () =>
      HttpResponse.json({
        unlimited: false,
        outOfCredits: false,
        canAddCredits: false,
        addCreditsUrl: 'https://projects.mastra.ai/add-credits/org-1',
      }),
    ),
  );
  const route = stubDraftRoute({ createGate: create.promise, failedCreates, defaultModelId: 'openai/gpt-4o-mini' });
  const user = userEvent.setup();
  const client = createQueryClient();
  const router = createAppRouter({ queryClient: client, api: TEST_API }, routes =>
    createMemoryRouter(holdLoader(routes, 'work', boardLoad), {
      initialEntries: [`/factories/${FACTORY_ID}/user/new/${DRAFT_SESSION_ID}`],
    }),
  );
  const { container } = renderWithProviders(<RouterProvider router={router} />, client);
  const message = await screen.findByRole('textbox', { name: 'Message' });
  await waitFor(() => expect(message).toBeEnabled());
  return { user, route, client, router, create, message, container };
}

async function sendFirstPrompt(user: UserEvent, message: HTMLElement) {
  await user.type(message, 'fix the login bug');
  await user.keyboard('{Enter}');
  expect(await screen.findByText('fix the login bug', { selector: 'main p' }, { timeout: 5000 })).toBeInTheDocument();
}

async function sendAndLeaveForBoard(user: UserEvent, message: HTMLElement, router: ReturnType<typeof createAppRouter>) {
  await sendFirstPrompt(user, message);
  await act(() => router.navigate(`/factories/${FACTORY_ID}/work`));
  await waitFor(() => expect(screen.queryByText('fix the login bug', { selector: 'main p' })).not.toBeInTheDocument());
}

async function createSessionWhileBoardLoads(failedCreates = 0) {
  const board = deferred();
  const { user, route, client, router, create, message } = await openDraftWithPendingCreate(
    failedCreates,
    board.promise,
  );
  await sendFirstPrompt(user, message);
  await waitFor(() => expect(route.createBodies).toHaveLength(1));

  await act(async () => {
    void router.navigate(`/factories/${FACTORY_ID}/work`);
  });
  await waitFor(() => expect(router.state.navigation.state).toBe('loading'));
  route.finishWorkspace();
  create.resolve();
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(message).toBeInTheDocument();

  board.resolve();
  await waitFor(() => expect(message).not.toBeInTheDocument());
  expect(router.state.location.pathname).toBe(`/factories/${FACTORY_ID}/work`);
  return { user, route, client, router };
}

async function returnToPendingDraft(router: ReturnType<typeof createAppRouter>) {
  await act(async () => {
    void router.navigate(-1);
  });
  await waitFor(() =>
    expect(router.state.navigation.location?.pathname).toBe(`/factories/${FACTORY_ID}/user/new/${DRAFT_SESSION_ID}`),
  );
}

describe('a user session draft on the real thread route', () => {
  it('given a new draft, when the first prompt is sent, then the session starts without a mode picker or mode switch', async () => {
    const route = stubDraftRoute({ defaultModelId: 'openai/gpt-4o-mini' });
    const user = userEvent.setup();
    const router = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/user/new/${DRAFT_SESSION_ID}`],
    });
    const { client } = renderWithProviders(<RouterProvider router={router} />);

    const message = await screen.findByRole('textbox', { name: 'Message' });
    await waitFor(() => expect(message).toBeEnabled());
    expect(screen.queryByLabelText('Session mode')).not.toBeInTheDocument();
    await user.type(message, 'fix the login bug');
    await user.keyboard('{Enter}');

    await waitFor(() =>
      expect(route.createBodies).toEqual([
        { sessionId: DRAFT_SESSION_ID, title: 'fix the login bug', visibility: 'private' },
      ]),
    );
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/factories/${FACTORY_ID}/user/threads/${DRAFT_SESSION_ID}`),
    );
    await waitFor(() => expect(route.posted).toEqual(['fix the login bug']));
    expect(route.modelSwitchRequests).toBe(0);
    const thread = within(screen.getByRole('main'));
    // The title lands in the header breadcrumb as well; the transcript renders the message as a paragraph.
    await waitFor(() => expect(thread.getByText('fix the login bug', { selector: 'p' })).toBeInTheDocument());
    expect(thread.queryByText(/Failed to load messages/)).not.toBeInTheDocument();

    route.finishWorkspace();
    await waitForMutationsIdle(client);
    expect(route.posted).toEqual(['fix the login bug']);
  });

  // The route loader starts the read before the page mounts, so the page may join that read in flight.
  it.each([
    ['without route loaders', false],
    ['with route loaders', true],
  ])(
    'reads a session reopened before its thread exists as empty, then loads it once the session boots (%s)',
    async (_, withLoaders) => {
      const route = stubDraftRoute({
        persistedMessages: [
          {
            id: 'persisted-prompt',
            role: 'user',
            createdAt: '2026-08-07T09:00:01.000Z',
            content: { format: 2, parts: [{ type: 'text', text: 'resume after reload' }] },
          },
        ],
      });
      // The history read answers after the session's, so the page joins a read the loader already started.
      let historyReads = 0;
      let answerFirstHistoryRead = () => {};
      const firstHistoryRead = new Promise<void>(resolve => {
        answerFirstHistoryRead = resolve;
      });
      server.use(
        http.get(
          `${TEST_BASE_URL}/api/agent-controller/code/sessions/:resourceId/threads/:threadId/messages`,
          async () => {
            if (historyReads++ === 0) await firstHistoryRead;
            // Falls through to the fixture's answer: a 404 until the session boots.
          },
        ),
      );
      // A reload lands straight on the thread route, with none of the draft handoff's client state.
      const loaderClient = withLoaders ? createQueryClient() : undefined;
      const router = createMemoryRouter(createAppRoutes(loaderClient && { queryClient: loaderClient, api: TEST_API }), {
        initialEntries: [`/factories/${FACTORY_ID}/user/threads/${DRAFT_SESSION_ID}`],
      });
      const { client } = renderWithProviders(<RouterProvider router={router} />, loaderClient);

      await screen.findByRole('textbox', { name: 'Message' });
      await waitFor(() => expect(client.getQueryData(queryKeys.userSession(DRAFT_SESSION_ID))).toBeDefined());
      answerFirstHistoryRead();
      await waitFor(() =>
        expect(
          client.getQueryData(
            queryKeys.agentControllerThreadMessages(
              'code',
              DRAFT_SESSION_ID,
              DRAFT_SESSION_ID,
              INITIAL_THREAD_MESSAGE_LIMIT,
            ),
          ),
        ).toEqual([]),
      );
      expect(screen.queryByText(/Failed to load messages/)).not.toBeInTheDocument();

      route.finishWorkspace();
      expect(await screen.findByText('resume after reload', undefined, { timeout: 5000 })).toBeInTheDocument();
      expect(screen.queryByText(/Failed to load messages/)).not.toBeInTheDocument();
    },
  );

  it('hands a thinking level picked in the draft to the new session with its model', async () => {
    const route = stubDraftRoute({ defaultModelId: 'openai/gpt-4o-mini' });
    const user = userEvent.setup();
    const router = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/user/new/${DRAFT_SESSION_ID}`],
    });
    const { client } = renderWithProviders(<RouterProvider router={router} />);

    const message = await screen.findByRole('textbox', { name: 'Message' });
    await waitFor(() => expect(message).toBeEnabled());
    const modelPicker = await screen.findByLabelText('Session model');
    await waitFor(() => expect(modelPicker).toBeEnabled());
    await user.click(modelPicker);
    await screen.findByRole('group', { name: 'Thinking: Medium (Personal pack)' });
    const ramp = screen.getByRole('slider', { name: 'Thinking' });
    fireEvent.change(ramp, { target: { value: '3' } });
    fireEvent.keyUp(ramp);
    await user.type(message, 'think harder');
    await user.keyboard('{Enter}');

    await waitFor(() => expect(route.posted).toEqual(['think harder']));
    expect(route.bindingsBeforePrompt).toEqual(['model:openai/gpt-4o-mini thinking:high']);

    route.finishWorkspace();
    await waitForMutationsIdle(client);
  });

  it('starts the session on the draft model at its default level when the draft level is reset before the first message', async () => {
    const route = stubDraftRoute({ defaultModelId: 'openai/gpt-4o-mini' });
    const user = userEvent.setup();
    const router = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/user/new/${DRAFT_SESSION_ID}`],
    });
    const { client } = renderWithProviders(<RouterProvider router={router} />);

    const message = await screen.findByRole('textbox', { name: 'Message' });
    await waitFor(() => expect(message).toBeEnabled());
    const modelPicker = await screen.findByLabelText('Session model');
    await waitFor(() => expect(modelPicker).toBeEnabled());
    await user.click(modelPicker);
    await screen.findByRole('group', { name: 'Thinking: Medium (Personal pack)' });
    const ramp = screen.getByRole('slider', { name: 'Thinking' });
    fireEvent.change(ramp, { target: { value: '3' } });
    fireEvent.keyUp(ramp);
    await user.click(await screen.findByRole('button', { name: 'Use default' }));
    expect(await screen.findByRole('group', { name: 'Thinking: Medium (Built-in default)' })).toBeInTheDocument();
    await user.type(message, 'use the default');
    await user.keyboard('{Enter}');

    await waitFor(() => expect(route.posted).toEqual(['use the default']));
    expect(route.bindingsBeforePrompt).toEqual(['model:openai/gpt-4o-mini']);

    route.finishWorkspace();
    await waitForMutationsIdle(client);
  });

  it('sends a prompt submitted while the draft model resolves once the model is ready', async () => {
    let releaseModelDefaults = () => {};
    const modelDefaultsGate = new Promise<void>(resolve => {
      releaseModelDefaults = resolve;
    });
    const route = stubDraftRoute({ modelDefaultsGate, defaultModelId: 'openai/gpt-4o-mini' });
    const user = userEvent.setup();
    const router = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/user/new/${DRAFT_SESSION_ID}`],
    });
    const { client } = renderWithProviders(<RouterProvider router={router} />);

    const message = await screen.findByRole('textbox', { name: 'Message' });
    expect(await screen.findByLabelText('Loading model')).toBeInTheDocument();
    expect(message).toBeEnabled();

    await user.type(message, 'fix the login bug');
    await user.keyboard('{Enter}');

    expect(await screen.findByRole('button', { name: 'Send message' })).toHaveAttribute('title', 'Starting session…');
    expect(message).toBeEnabled();
    expect(message).toHaveAttribute('readonly');
    expect(route.createBodies).toEqual([]);

    releaseModelDefaults();

    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/factories/${FACTORY_ID}/user/threads/${DRAFT_SESSION_ID}`),
    );
    await waitFor(() => expect(route.posted).toEqual(['fix the login bug']));
    expect(route.createBodies).toHaveLength(1);

    route.finishWorkspace();
    await waitForMutationsIdle(client);
  });

  it('shows the prompt on the draft while the session is created, then opens the thread and sends it once', async () => {
    let finishCreate = () => {};
    const createGate = new Promise<void>(resolve => {
      finishCreate = resolve;
    });
    const route = stubDraftRoute({ createGate, defaultModelId: 'openai/gpt-4o-mini' });
    const user = userEvent.setup();
    const client = createQueryClient();
    const router = createAppRouter({ queryClient: client, api: TEST_API }, routes =>
      createMemoryRouter(routes, { initialEntries: [`/factories/${FACTORY_ID}/user/new/${DRAFT_SESSION_ID}`] }),
    );
    renderWithProviders(<RouterProvider router={router} />, client);

    const message = await screen.findByRole('textbox', { name: 'Message' });
    await waitFor(() => expect(message).toBeEnabled());
    await user.type(message, 'fix the login bug');
    await user.keyboard('{Enter}');

    await waitFor(() => expect(route.createBodies).toHaveLength(1));
    expect(await screen.findByText('fix the login bug', { selector: 'main p' }, { timeout: 5000 })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(`/factories/${FACTORY_ID}/user/new/${DRAFT_SESSION_ID}`);
    expect(route.posted).toEqual([]);

    finishCreate();
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/factories/${FACTORY_ID}/user/threads/${DRAFT_SESSION_ID}`),
    );
    await waitFor(() => expect(route.posted).toEqual(['fix the login bug']));
    expect(within(screen.getByRole('main')).getAllByText('fix the login bug', { selector: 'p' })).toHaveLength(1);

    route.finishWorkspace();
    await waitForMutationsIdle(client);
  });

  it.each(['before', 'after'])(
    'sends the first prompt once when Back returns %s session creation finishes',
    async timing => {
      const { user, route, client, router, create, message } = await openDraftWithPendingCreate();
      await sendAndLeaveForBoard(user, message, router);

      if (timing === 'before') {
        await returnToPendingDraft(router);
        create.resolve();
      } else {
        create.resolve();
        await waitFor(() => expect(client.getQueryData(queryKeys.userSession(DRAFT_SESSION_ID))).toBeDefined());
        await waitForMutationsIdle(client);
        expect(router.state.location.pathname).toBe(`/factories/${FACTORY_ID}/work`);
        await act(() => router.navigate(-1));
      }

      await waitFor(() =>
        expect(router.state.location.pathname).toBe(`/factories/${FACTORY_ID}/user/threads/${DRAFT_SESSION_ID}`),
      );
      await waitFor(() => expect(route.posted).toEqual(['fix the login bug']));
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('');
      expect(screen.queryByText(/The previous message may not have been sent/)).not.toBeInTheDocument();
      expect(route.createBodies).toHaveLength(1);

      route.finishWorkspace();
      await waitForMutationsIdle(client);
    },
  );

  it('keeps a second draft open if someone leaves again while Back waits for the first session', async () => {
    const { user, route, client, router, create, message } = await openDraftWithPendingCreate();
    await sendAndLeaveForBoard(user, message, router);
    await returnToPendingDraft(router);

    const otherDraft = `/factories/${FACTORY_ID}/user/new/${OTHER_DRAFT_SESSION_ID}`;
    await act(() => router.navigate(otherDraft));
    const otherMessage = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(otherMessage, 'another task');
    create.resolve();
    await waitForMutationsIdle(client);
    expect(router.state.location.pathname).toBe(otherDraft);
    expect(otherMessage).toHaveValue('another task');
    expect(route.posted).toEqual([]);

    await act(() => router.navigate(`/factories/${FACTORY_ID}/user/threads/${DRAFT_SESSION_ID}`));
    await waitFor(() => expect(route.posted).toEqual(['fix the login bug']));
    expect(route.createBodies).toHaveLength(1);
    route.finishWorkspace();
    await waitForMutationsIdle(client);
  });

  it('restores the prompt, image and model for retry when creation fails after Back', async () => {
    const { user, route, client, router, create, message, container } = await openDraftWithPendingCreate(1);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Attach images' })).toBeEnabled());
    await pickModelWithHighThinking(user);
    const form = container.querySelector('form');
    assert(form);
    fireEvent.drop(form, { dataTransfer: { files: [new File(['png'], 'shot.png', { type: 'image/png' })] } });
    expect(await screen.findByRole('button', { name: 'Remove shot.png' })).toBeInTheDocument();
    await sendAndLeaveForBoard(user, message, router);
    await returnToPendingDraft(router);
    create.resolve();

    expect(await screen.findByText(/Could not create the session/, undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(`/factories/${FACTORY_ID}/user/new/${DRAFT_SESSION_ID}`);
    expect(screen.getAllByText(/Could not create the session/)).toHaveLength(1);
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('fix the login bug');
    expect(screen.getByRole('button', { name: 'Remove shot.png' })).toBeInTheDocument();
    expect(screen.queryByText('fix the login bug', { selector: 'main p' })).not.toBeInTheDocument();
    expect(route.createBodies).toHaveLength(1);

    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus());
    await user.keyboard('{Enter}');
    await waitFor(() => expect(route.posted).toEqual(['fix the login bug']));
    expect(route.bindingsBeforePrompt).toEqual(['model:openai/gpt-5.4-mini thinking:high']);
    expect(route.createBodies).toHaveLength(2);
    expect(screen.queryByText(/Could not create the session/)).not.toBeInTheDocument();

    route.finishWorkspace();
    await waitForMutationsIdle(client);
  });

  it('restores the first prompt on Back when session creation fails while the board loads', async () => {
    const { user, route, client, router } = await createSessionWhileBoardLoads(1);
    await act(() => router.navigate(-1));

    const message = await screen.findByRole('textbox', { name: 'Message' });
    await waitFor(() => expect(message).toHaveValue('fix the login bug'));
    expect(screen.getAllByText(/Could not create the session/)).toHaveLength(1);
    expect(route.posted).toEqual([]);

    await waitFor(() => expect(message).toHaveFocus());
    await user.keyboard('{Enter}');
    await waitFor(() => expect(route.posted).toEqual(['fix the login bug']));
    expect(route.createBodies).toHaveLength(2);
    expect(screen.queryByText(/Could not create the session/)).not.toBeInTheDocument();
    await waitForMutationsIdle(client);
  });

  it('leaves someone who clicked the board where they went when the session answers while the board loads', async () => {
    const { route, client, router } = await createSessionWhileBoardLoads();
    expect(client.getQueryData(queryKeys.userSession(DRAFT_SESSION_ID))).toBeDefined();
    expect(route.createBodies).toHaveLength(1);

    await act(() => router.navigate(`/factories/${FACTORY_ID}/user/threads/${DRAFT_SESSION_ID}`));
    await waitFor(() => expect(route.posted).toEqual(['fix the login bug']));

    await waitForMutationsIdle(client);
  });

  it('leaves someone who clicked the board where they went when the thread sends its handed-off prompt as its session is read', async () => {
    const sessionRead = deferred();
    const boardLoads = deferred();
    const route = stubDraftRoute({ sessionReadGate: sessionRead.promise, defaultModelId: 'openai/gpt-4o-mini' });
    route.finishWorkspace();
    const threadPath = `/factories/${FACTORY_ID}/user/threads/${DRAFT_SESSION_ID}`;
    // This tab started the session, so its thread opens with the first prompt to send.
    const handoff = startPromptHandoff(DRAFT_SESSION_ID, 'fix the login bug', { modelSelection: { kind: 'default' } });
    const client = createQueryClient();
    const router = createAppRouter({ queryClient: client, api: TEST_API }, routes =>
      createMemoryRouter(holdLoader(routes, 'work', boardLoads.promise), {
        initialEntries: [{ pathname: threadPath, state: handoff }],
      }),
    );
    renderWithProviders(<RouterProvider router={router} />, client);
    expect(await screen.findByText('fix the login bug', { selector: 'main p' }, { timeout: 5000 })).toBeInTheDocument();

    const toBoard = router.navigate(`/factories/${FACTORY_ID}/work`);
    await waitFor(() => expect(router.state.navigation.state).toBe('loading'));
    sessionRead.resolve();
    await waitFor(() => expect(route.posted).toEqual(['fix the login bug']));
    boardLoads.resolve();
    await toBoard;
    await waitFor(() => expect(router.state.location.pathname).toBe(`/factories/${FACTORY_ID}/work`));

    // History kept the prompt on the thread's entry; going back shows it once and doesn't send it again.
    await router.navigate(-1);
    await waitFor(() => expect(router.state.location.pathname).toBe(threadPath));
    await waitForMutationsIdle(client);
    expect(route.posted).toEqual(['fix the login bug']);
    expect(within(screen.getByRole('main')).getAllByText('fix the login bug', { selector: 'p' })).toHaveLength(1);
  });

  it('drops a held send when its draft is left, keeping the person on the draft they moved to', async () => {
    let releaseModelDefaults = () => {};
    const modelDefaultsGate = new Promise<void>(resolve => {
      releaseModelDefaults = resolve;
    });
    const route = stubDraftRoute({ modelDefaultsGate, defaultModelId: 'openai/gpt-4o-mini' });
    const user = userEvent.setup();
    const router = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/user/new/${DRAFT_SESSION_ID}`],
    });
    const { client } = renderWithProviders(<RouterProvider router={router} />);

    const message = await screen.findByRole('textbox', { name: 'Message' });
    expect(await screen.findByLabelText('Loading model')).toBeInTheDocument();
    await user.type(message, 'fix the login bug');
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('button', { name: 'Send message' })).toHaveAttribute('title', 'Starting session…');

    const otherDraftPath = `/factories/${FACTORY_ID}/user/new/${OTHER_DRAFT_SESSION_ID}`;
    await router.navigate(otherDraftPath);
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).not.toHaveAttribute('readonly'));
    await user.type(screen.getByRole('textbox', { name: 'Message' }), 'a second idea');

    releaseModelDefaults();

    await waitFor(() => expect(screen.queryByLabelText('Loading model')).not.toBeInTheDocument());
    await waitForMutationsIdle(client);
    expect(router.state.location.pathname).toBe(otherDraftPath);
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('a second idea');
    expect(route.createBodies).toEqual([]);
  });

  it('starts no session from a held send when the model it waited on has no key', async () => {
    let releaseModelDefaults = () => {};
    const modelDefaultsGate = new Promise<void>(resolve => {
      releaseModelDefaults = resolve;
    });
    const route = stubDraftRoute({ modelDefaultsGate, defaultModelId: 'openai/gpt-4o-mini' });
    server.use(
      http.get(`${TEST_BASE_URL}/web/config/providers`, () =>
        HttpResponse.json({ providers: [{ provider: 'openai', source: 'none' }] }),
      ),
    );
    const user = userEvent.setup();
    const router = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/user/new/${DRAFT_SESSION_ID}`],
    });
    const { client } = renderWithProviders(<RouterProvider router={router} />);

    const message = await screen.findByRole('textbox', { name: 'Message' });
    expect(await screen.findByLabelText('Loading model')).toBeInTheDocument();
    await user.type(message, 'fix the login bug');
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('button', { name: 'Send message' })).toHaveAttribute('title', 'Starting session…');

    releaseModelDefaults();

    expect(await screen.findByRole('region', { name: 'Provider credential required' })).toBeInTheDocument();
    await waitForMutationsIdle(client);
    expect(route.createBodies).toEqual([]);
    expect(router.state.location.pathname).toBe(`/factories/${FACTORY_ID}/user/new/${DRAFT_SESSION_ID}`);
  });

  it('retries a failed start on the model and thinking level picked in the draft', async () => {
    const route = stubDraftRoute({ failedCreates: 1, defaultModelId: 'openai/gpt-4o-mini' });
    const user = userEvent.setup();
    const router = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/user/new/${DRAFT_SESSION_ID}`],
    });
    const { client } = renderWithProviders(<RouterProvider router={router} />);

    const message = await screen.findByRole('textbox', { name: 'Message' });
    await waitFor(() => expect(message).toBeEnabled());
    await pickModelWithHighThinking(user);
    await user.type(message, 'fix the login bug');
    await user.keyboard('{Enter}');

    expect(await screen.findByText(/Could not create the session/, undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(`/factories/${FACTORY_ID}/user/new/${DRAFT_SESSION_ID}`);
    const restored = screen.getByRole('textbox', { name: 'Message' });
    await waitFor(() => expect(restored).toBeEnabled());
    restored.focus();
    await user.keyboard('{Enter}');

    await waitFor(() => expect(route.posted).toEqual(['fix the login bug']));
    expect(route.createBodies).toHaveLength(2);
    expect(route.bindingsBeforePrompt).toEqual(['model:openai/gpt-5.4-mini thinking:high']);

    route.finishWorkspace();
    await waitForMutationsIdle(client);
  });

  it('sends the prompt on the model and thinking level picked in the draft once they apply, when the draft is left early', async () => {
    let finishCreate = () => {};
    const createGate = new Promise<void>(resolve => {
      finishCreate = resolve;
    });
    let finishModelSwitch = () => {};
    const modelSwitchGate = new Promise<void>(resolve => {
      finishModelSwitch = resolve;
    });
    const route = stubDraftRoute({ createGate, modelSwitchGate, defaultModelId: 'openai/gpt-4o-mini' });
    const user = userEvent.setup();
    const router = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/user/new/${DRAFT_SESSION_ID}`],
    });
    const { client } = renderWithProviders(<RouterProvider router={router} />);

    const message = await screen.findByRole('textbox', { name: 'Message' });
    await waitFor(() => expect(message).toBeEnabled());
    await pickModelWithHighThinking(user);
    await sendFirstPrompt(user, message);

    await router.navigate(`/factories/${FACTORY_ID}/user/new/${OTHER_DRAFT_SESSION_ID}`);
    await waitFor(() =>
      expect(screen.queryByText('fix the login bug', { selector: 'main p' })).not.toBeInTheDocument(),
    );
    finishCreate();
    await waitFor(() => expect(client.getQueryData(queryKeys.userSession(DRAFT_SESSION_ID))).toBeDefined());
    await router.navigate(`/factories/${FACTORY_ID}/user/threads/${DRAFT_SESSION_ID}`);
    await waitFor(() => expect(route.modelSwitchRequests).toBe(1));
    expect(route.posted).toEqual([]);

    finishModelSwitch();

    await waitFor(() => expect(route.posted).toEqual(['fix the login bug']));
    expect(route.bindingsBeforePrompt).toEqual(['model:openai/gpt-5.4-mini thinking:high']);

    route.finishWorkspace();
    await waitForMutationsIdle(client);
  });
});
