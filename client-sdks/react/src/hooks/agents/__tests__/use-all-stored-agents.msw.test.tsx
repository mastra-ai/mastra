// @vitest-environment jsdom
import type { ListStoredAgentsResponse, StoredAgentResponse } from '@mastra/client-js';
import { waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';

import { server } from '../../../test/msw-server';
import { renderHookWithProviders, TEST_BASE_URL } from '../../../test/render';
import { useAllStoredAgents } from '../use-stored-agents';

const AGENTS_URL = `${TEST_BASE_URL}/api/stored/agents`;
// A failed read is retried by the client with backoff before it surfaces.
const AFTER_RETRIES = { timeout: 5000 };

const agent = (id: string): StoredAgentResponse => ({
  id,
  status: 'published',
  createdAt: '2026-10-02T00:00:00Z',
  updatedAt: '2026-10-02T00:00:00Z',
  name: id,
  instructions: 'Help',
  model: { provider: 'openai', name: 'gpt-4o' },
});

const page = (page: number, agents: StoredAgentResponse[], hasMore: boolean): ListStoredAgentsResponse => ({
  agents,
  total: agents.length,
  page,
  perPage: 100,
  hasMore,
});

/** Serves the stored agents a page at a time, and records the query string of each request. */
const servePages = (pages: ListStoredAgentsResponse[]) => {
  const requests: URLSearchParams[] = [];
  server.use(
    http.get(AGENTS_URL, ({ request }) => {
      const params = new URL(request.url).searchParams;
      requests.push(params);
      const served = pages[Number(params.get('page') ?? 0)];
      return served ? HttpResponse.json(served) : HttpResponse.json({ error: 'No such page' }, { status: 404 });
    }),
  );
  return requests;
};

describe('useAllStoredAgents', () => {
  describe('when every agent fits on one page', () => {
    it('returns them after one request', async () => {
      const requests = servePages([page(0, [agent('triage'), agent('billing')], false)]);

      const { result } = renderHookWithProviders(() => useAllStoredAgents());

      await waitFor(() => expect(result.current.data?.map(a => a.id)).toEqual(['triage', 'billing']));
      expect(requests.map(params => params.get('page'))).toEqual(['0']);
    });
  });

  describe('when the agents span several pages', () => {
    it('returns the agents of every page, in order', async () => {
      const requests = servePages([
        page(0, [agent('triage')], true),
        page(1, [agent('billing')], true),
        page(2, [agent('support')], false),
      ]);

      const { result } = renderHookWithProviders(() => useAllStoredAgents());

      await waitFor(() => expect(result.current.data?.map(a => a.id)).toEqual(['triage', 'billing', 'support']));
      expect(requests.map(params => params.get('page'))).toEqual(['0', '1', '2']);
    });

    it('reads past a page that shows none of them', async () => {
      // The server hides agents the caller may not see after it paginates, so a page can come back empty with more to go.
      const requests = servePages([page(0, [], true), page(1, [agent('billing')], false)]);

      const { result } = renderHookWithProviders(() => useAllStoredAgents());

      await waitFor(() => expect(result.current.data?.map(a => a.id)).toEqual(['billing']));
      expect(requests.map(params => params.get('page'))).toEqual(['0', '1']);
    });

    it('stays pending until the last page arrives', async () => {
      let release: () => void = () => {};
      const lastPageReady = new Promise<void>(resolve => {
        release = resolve;
      });
      server.use(
        http.get(AGENTS_URL, async ({ request }) => {
          if (new URL(request.url).searchParams.get('page') === '0') {
            return HttpResponse.json(page(0, [agent('triage')], true));
          }
          await lastPageReady;
          return HttpResponse.json(page(1, [agent('billing')], false));
        }),
      );

      const { result } = renderHookWithProviders(() => useAllStoredAgents());

      await new Promise(resolve => setTimeout(resolve, 50));
      expect(result.current.isPending).toBe(true);
      release();
      await waitFor(() => expect(result.current.data?.map(a => a.id)).toEqual(['triage', 'billing']));
    });

    it('asks every page for the same agents', async () => {
      const requests = servePages([page(0, [agent('triage')], true), page(1, [agent('billing')], false)]);

      const { result } = renderHookWithProviders(() => useAllStoredAgents({ status: 'draft' }));

      await waitFor(() => expect(result.current.data).toHaveLength(2));
      expect(requests.map(params => params.get('status'))).toEqual(['draft', 'draft']);
    });
  });

  describe('when a later page fails to load', () => {
    it('fails rather than returning part of the agents', async () => {
      servePages([page(0, [agent('triage')], true)]);

      const { result } = renderHookWithProviders(() => useAllStoredAgents());

      await waitFor(() => expect(result.current.isError).toBe(true), AFTER_RETRIES);
      expect(result.current.data).toBeUndefined();
    });
  });
});
