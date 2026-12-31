// @vitest-environment jsdom
import { waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';

import { server } from '../../../test/msw-server';
import { renderHookWithProviders, TEST_BASE_URL } from '../../../test/render';
import { useKnowledgeItemLinks } from '../index';
import { itemLinksResponse } from './fixtures/sequence';

const base = `${TEST_BASE_URL}/api/knowledge/main/pages/log/item-links`;

describe('useKnowledgeItemLinks', () => {
  describe('when a host shows a page of a timeline', () => {
    it('reads the links of exactly the shown items, in one request', async () => {
      const seen: string[][] = [];
      server.use(
        http.get(base, ({ request }) => {
          seen.push(new URL(request.url).searchParams.getAll('itemId'));
          return HttpResponse.json(itemLinksResponse());
        }),
      );
      const { result } = renderHookWithProviders(() =>
        useKnowledgeItemLinks({ knowledgeKey: 'main', pageId: 'log', itemIds: ['i1', 'i2'] }),
      );
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(seen).toEqual([['i1', 'i2']]);
      expect(result.current.data?.items[0]?.out.edges[0]?.to).toEqual({ pageId: 'runbook', itemId: null });
    });
  });

  describe('when polling changes the items on the same timeline', () => {
    it('keeps the previous links until the new read completes', async () => {
      let finish = () => {};
      const held = new Promise<void>(resolve => {
        finish = resolve;
      });
      server.use(
        http.get(base, async ({ request }) => {
          const ids = new URL(request.url).searchParams.getAll('itemId');
          if (ids.includes('i2')) await held;
          return HttpResponse.json(itemLinksResponse());
        }),
      );
      const { result, rerender } = renderHookWithProviders(
        ({ itemIds }) => useKnowledgeItemLinks({ knowledgeKey: 'main', pageId: 'log', itemIds }),
        { initialProps: { itemIds: ['i1'] } },
      );
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      rerender({ itemIds: ['i1', 'i2'] });
      try {
        expect(result.current.data?.items[0]?.out.edges[0]?.to.pageId).toBe('runbook');
        expect(result.current.isPending).toBe(false);
      } finally {
        finish();
      }
      await waitFor(() => expect(result.current.isFetching).toBe(false));
    });
  });

  describe('when the host switches timeline or instance', () => {
    it.each([
      { knowledgeKey: 'main', pageId: 'other' },
      { knowledgeKey: 'other', pageId: 'log' },
    ])('does not show links from the previous $knowledgeKey/$pageId', async next => {
      server.use(
        http.get(`${TEST_BASE_URL}/api/knowledge/:key/pages/:page/item-links`, () =>
          HttpResponse.json(itemLinksResponse()),
        ),
      );
      const { result, rerender } = renderHookWithProviders(
        props => useKnowledgeItemLinks({ ...props, itemIds: ['i1'] }),
        { initialProps: { knowledgeKey: 'main', pageId: 'log' } },
      );
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      rerender(next);
      expect(result.current.data).toBeUndefined();
    });
  });

  describe('when no items are shown yet', () => {
    it('reads nothing', async () => {
      let calls = 0;
      server.use(
        http.get(base, () => {
          calls++;
          return HttpResponse.json(itemLinksResponse());
        }),
      );
      const { result } = renderHookWithProviders(() =>
        useKnowledgeItemLinks({ knowledgeKey: 'main', pageId: 'log', itemIds: [] }),
      );
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(result.current.fetchStatus).toBe('idle');
      expect(calls).toBe(0);
    });
  });
});
