// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';

import { MastraReactProvider } from '../../../mastra-react-provider';
import { server } from '../../../test/msw-server';
import { TEST_BASE_URL } from '../../../test/render';
import { useChatModelCatalogRead } from '../use-chat-model-catalog';

const DRAFT = 'd1';
const DRAFT_MODEL = 'deepseek/deepseek-flash';

const modelsAnswer = (id: string) =>
  HttpResponse.json({ models: [{ id, provider: id.split('/')[0], modelName: id, hasApiKey: true }] });

/** Answers the settings catalog at once, and each session's catalog only once `answers[sessionId]` resolves. */
function serveCatalogs(sessionModels: Record<string, string>) {
  const answers = Object.fromEntries(
    Object.keys(sessionModels).map(sessionId => [sessionId, Promise.withResolvers<void>()]),
  );
  server.use(
    http.get(`${TEST_BASE_URL}/web/config/models`, async ({ request }) => {
      const sessionId = new URL(request.url).searchParams.get('sessionId');
      if (!sessionId) return modelsAnswer(DRAFT_MODEL);
      await answers[sessionId]?.promise;
      return modelsAnswer(sessionModels[sessionId] ?? 'unknown/model');
    }),
  );
  return answers;
}

/** A draft passes `draft`; a session passes its id. */
type ChatAt = { draft: string } | { session: string };

function renderCatalog(initialProps: ChatAt) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MastraReactProvider baseUrl={TEST_BASE_URL}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </MastraReactProvider>
  );
  const view = renderHook(
    (at: ChatAt) => {
      const sessionId = 'session' in at ? at.session : '';
      return useChatModelCatalogRead({
        factoryId: undefined,
        kind: 'user',
        draftSessionId: 'draft' in at ? at.draft : undefined,
        sessionId,
        resourceId: 'r1',
        threadId: sessionId,
        resourceReady: true,
      });
    },
    { wrapper, initialProps },
  );
  const shownModels = () => view.result.current.catalog?.models?.map(model => model.id);
  return { ...view, shownModels };
}

describe('when a draft chat gains its session', () => {
  it("keeps the catalog it showed until the session's own catalog arrives", async () => {
    const answers = serveCatalogs({ [DRAFT]: 'openai/gpt-5' });
    const { rerender, shownModels } = renderCatalog({ draft: DRAFT });
    await waitFor(() => expect(shownModels()).toEqual([DRAFT_MODEL]));

    rerender({ session: DRAFT });
    expect(shownModels()).toEqual([DRAFT_MODEL]);

    await act(async () => answers[DRAFT]!.resolve());
    await waitFor(() => expect(shownModels()).toEqual(['openai/gpt-5']));
  });

  it("shows no catalog in another session opened before the started session's catalog arrives", async () => {
    const answers = serveCatalogs({ [DRAFT]: 'openai/gpt-5', t2: 'anthropic/claude' });
    const { result, rerender, shownModels } = renderCatalog({ draft: DRAFT });
    await waitFor(() => expect(shownModels()).toEqual([DRAFT_MODEL]));
    rerender({ session: DRAFT });

    rerender({ session: 't2' });
    expect(result.current.catalog).toBeUndefined();

    await act(async () => answers.t2!.resolve());
    await waitFor(() => expect(shownModels()).toEqual(['anthropic/claude']));
  });
});

describe('when a draft chat moves to an existing session instead', () => {
  it("shows no catalog until that session's own arrives", async () => {
    const answers = serveCatalogs({ t2: 'anthropic/claude' });
    const { result, rerender, shownModels } = renderCatalog({ draft: DRAFT });
    await waitFor(() => expect(shownModels()).toEqual([DRAFT_MODEL]));

    rerender({ session: 't2' });
    expect(result.current.catalog).toBeUndefined();

    await act(async () => answers.t2!.resolve());
    await waitFor(() => expect(shownModels()).toEqual(['anthropic/claude']));
  });
});

describe('when the chat moves to another existing session', () => {
  it("shows no catalog until that session's own arrives", async () => {
    const answers = serveCatalogs({ t1: 'openai/gpt-5', t2: 'anthropic/claude' });
    const { result, rerender, shownModels } = renderCatalog({ session: 't1' });
    await act(async () => answers.t1!.resolve());
    await waitFor(() => expect(shownModels()).toEqual(['openai/gpt-5']));

    rerender({ session: 't2' });
    expect(result.current.catalog).toBeUndefined();

    await act(async () => answers.t2!.resolve());
    await waitFor(() => expect(shownModels()).toEqual(['anthropic/claude']));
  });
});
