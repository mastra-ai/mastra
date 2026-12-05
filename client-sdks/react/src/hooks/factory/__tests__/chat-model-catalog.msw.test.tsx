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

const modelsAnswer = (id: string) =>
  HttpResponse.json({ models: [{ id, provider: id.split('/')[0], modelName: id, hasApiKey: true }] });

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => (
    <MastraReactProvider baseUrl={TEST_BASE_URL}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </MastraReactProvider>
  );
}

describe('when a draft chat gains its session', () => {
  it("keeps the catalog it showed until the session's own catalog arrives", async () => {
    const sessionAnswer = Promise.withResolvers<void>();
    server.use(
      http.get(`${TEST_BASE_URL}/web/config/models`, async ({ request }) => {
        if (!new URL(request.url).searchParams.has('sessionId')) return modelsAnswer('deepseek/deepseek-flash');
        await sessionAnswer.promise;
        return modelsAnswer('openai/gpt-5');
      }),
    );
    const { result, rerender } = renderHook(
      ({ threadId }: { threadId?: string }) =>
        useChatModelCatalogRead({
          factoryId: undefined,
          kind: 'user',
          draftSessionId: threadId ? undefined : 'draft',
          sessionId: threadId ?? '',
          resourceId: 'r1',
          threadId: threadId ?? '',
          resourceReady: true,
        }),
      { wrapper: setup(), initialProps: {} },
    );
    const shownModels = () => result.current.catalog?.models?.map(model => model.id);
    await waitFor(() => expect(shownModels()).toEqual(['deepseek/deepseek-flash']));

    rerender({ threadId: 't1' });
    expect(shownModels()).toEqual(['deepseek/deepseek-flash']);

    await act(async () => sessionAnswer.resolve());
    await waitFor(() => expect(shownModels()).toEqual(['openai/gpt-5']));
  });
});

describe('when the chat moves to another existing session', () => {
  it("shows no catalog until that session's own arrives", async () => {
    const secondAnswer = Promise.withResolvers<void>();
    server.use(
      http.get(`${TEST_BASE_URL}/web/config/models`, async ({ request }) => {
        if (new URL(request.url).searchParams.get('sessionId') === 't1') return modelsAnswer('openai/gpt-5');
        await secondAnswer.promise;
        return modelsAnswer('deepseek/deepseek-flash');
      }),
    );
    const { result, rerender } = renderHook(
      ({ threadId }: { threadId: string }) =>
        useChatModelCatalogRead({
          factoryId: undefined,
          kind: 'user',
          sessionId: threadId,
          resourceId: 'r1',
          threadId,
          resourceReady: true,
        }),
      { wrapper: setup(), initialProps: { threadId: 't1' } },
    );
    await waitFor(() => expect(result.current.catalog?.models?.map(model => model.id)).toEqual(['openai/gpt-5']));

    rerender({ threadId: 't2' });
    expect(result.current.catalog).toBeUndefined();

    await act(async () => secondAnswer.resolve());
    await waitFor(() =>
      expect(result.current.catalog?.models?.map(model => model.id)).toEqual(['deepseek/deepseek-flash']),
    );
  });
});
