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
