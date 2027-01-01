// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { MastraReactProvider } from '../../../mastra-react-provider';
import { server } from '../../../test/msw-server';
import { useAgentMessages } from '../../agents/use-agent-messages';
import { useDeleteThread } from '../use-memory';

const BASE_URL = 'http://localhost:4111';

describe('useDeleteThread', () => {
  describe('when a visited thread is deleted with a custom onSuccess', () => {
    it('leaves none of its messages to show', async () => {
      const message = {
        id: 'm1',
        role: 'user',
        createdAt: '2026-01-01T00:00:00.000Z',
        content: { format: 2, parts: [{ type: 'text', text: 'Where is my order?' }] },
      };
      server.use(
        http.get(`${BASE_URL}/api/memory/threads/:threadId/messages`, () =>
          HttpResponse.json({ messages: [message], hasMore: false }),
        ),
        http.delete(`${BASE_URL}/api/memory/threads/:threadId`, () => HttpResponse.json({ result: 'Thread deleted' })),
      );
      const queryClient = new QueryClient();
      const wrapper = ({ children }: { children: ReactNode }) => (
        <MastraReactProvider baseUrl={BASE_URL}>
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        </MastraReactProvider>
      );
      const open = (threadId: string) =>
        renderHook(() => useAgentMessages({ agentId: 'support', threadId, memory: true }), { wrapper });
      for (const threadId of ['deleted', 'kept']) {
        const visit = open(threadId);
        await waitFor(() => expect(visit.result.current.isSuccess).toBe(true));
        visit.unmount();
      }

      const onSuccess = vi.fn();
      const { result } = renderHook(() => useDeleteThread({ queryOptions: { onSuccess } }), { wrapper });
      await act(() => result.current.mutateAsync({ threadId: 'deleted', agentId: 'support' }));

      expect(onSuccess).toHaveBeenCalledOnce();
      expect(open('deleted').result.current.data).toBeUndefined();
      expect(open('kept').result.current.data?.messages).toHaveLength(1);
    });
  });
});
