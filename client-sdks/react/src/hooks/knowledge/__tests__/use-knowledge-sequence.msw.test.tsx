// @vitest-environment jsdom
import { waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';

import { server } from '../../../test/msw-server';
import { renderHookWithProviders, TEST_BASE_URL } from '../../../test/render';
import { knowledgeSequenceQueryKey, useKnowledgeSequence, useKnowledgeSequencePreviews } from '../index';
import { sequenceItem, sequencePage } from './fixtures/sequence';

const base = `${TEST_BASE_URL}/api/knowledge/main/pages/general/sequence`;

describe('useKnowledgeSequence', () => {
  describe('when a host asks for the first page and a later page', () => {
    it('reads each page with its filters and cursor, in request order', async () => {
      const seen: URLSearchParams[] = [];
      server.use(
        http.get(base, ({ request }) => {
          const params = new URL(request.url).searchParams;
          seen.push(params);
          return HttpResponse.json(
            params.get('cursor') ? sequencePage(['c'], null) : sequencePage(['a', 'b'], 'older'),
          );
        }),
      );
      const { result } = renderHookWithProviders(() =>
        useKnowledgeSequence({
          knowledgeKey: 'main',
          pageId: 'general',
          requests: [{ q: 'deploy' }, { q: 'deploy', cursor: 'older' }],
          refetchInterval: false,
        }),
      );
      await waitFor(() => expect(result.current.every(state => state.isSuccess)).toBe(true));
      expect(result.current.map(state => state.data?.items.map(entry => entry.externalId))).toEqual([
        ['a', 'b'],
        ['c'],
      ]);
      expect(seen.map(params => [params.get('q'), params.get('cursor')])).toEqual(
        expect.arrayContaining([
          ['deploy', null],
          ['deploy', 'older'],
        ]),
      );
    });
  });

  describe('when no Knowledge instance is chosen', () => {
    it('asks the server nothing', async () => {
      let calls = 0;
      server.use(
        http.get(base, () => {
          calls++;
          return HttpResponse.json(sequencePage([], null));
        }),
      );
      const { result } = renderHookWithProviders(() =>
        useKnowledgeSequence({ knowledgeKey: undefined, pageId: 'general', requests: [{}] }),
      );
      expect(result.current[0]!.isPending).toBe(true);
      expect(calls).toBe(0);
    });
  });
});

describe('useKnowledgeSequencePreviews', () => {
  describe('when a deleted item precedes live preview items', () => {
    it('requests the limit of live rows without sharing the full-list cache', async () => {
      server.use(
        http.get(base, ({ request }) => {
          const liveOnly = new URL(request.url).searchParams.get('includeDeleted') === 'false';
          return HttpResponse.json(
            liveOnly
              ? sequencePage(['a', 'b', 'c', 'd', 'e'], null)
              : {
                  items: [
                    sequenceItem('deleted', { deletedAt: '2026-11-02T00:00:00.000Z' }),
                    ...sequencePage(['a', 'b', 'c', 'd'], null).items,
                  ],
                  nextCursor: 'older',
                },
          );
        }),
      );
      const { result, queryClient } = renderHookWithProviders(() =>
        useKnowledgeSequencePreviews({ knowledgeKey: 'main', pageIds: ['general'], limit: 5 }),
      );
      queryClient.setQueryData(
        knowledgeSequenceQueryKey('main', 'general', { limit: 5 }),
        sequencePage(['stale'], null),
      );
      await waitFor(() =>
        expect(result.current[0]!.data?.items.map(entry => entry.externalId)).toEqual(['a', 'b', 'c', 'd', 'e']),
      );
    });
  });
});
