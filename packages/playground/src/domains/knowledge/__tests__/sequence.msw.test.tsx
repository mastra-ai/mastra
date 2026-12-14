import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { KnowledgeSequenceView } from '../../../pages/knowledge/sequence';
import { server } from '../../../test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '../../../test/render';
import { sequenceItem, sequencePage, sequenceResponse, timelineInfo } from './fixtures/sequence';
import { pageResponse } from './fixtures/sequence-explorer-responses';

function Sequence({
  info = timelineInfo,
  onOpenPage,
}: {
  info?: typeof timelineInfo;
  onOpenPage?: (pageId: string) => void;
}) {
  return (
    <KnowledgeSequenceView knowledgeKey="main" live={false} pageId="general" info={info} onOpenPage={onOpenPage} />
  );
}

describe('Studio sequence link lookups', () => {
  describe.each([
    {
      condition: 'many unique refs and duplicate refs',
      body: Array.from({ length: 60 }, (_, i) => `[[scope:docs#page-${i}]] [[scope:docs#page-${i}]]`).join(' '),
      navigation: true,
      expected: 40,
    },
    {
      condition: 'bare names mixed with address refs',
      body: '[[Unresolved name]] [[scope:docs#one]] [[scope:docs#one]]',
      navigation: true,
      expected: 1,
    },
    { condition: 'links without page navigation', body: '[[scope:docs#one]]', navigation: false, expected: 0 },
  ])('when the body contains $condition', ({ body, navigation, expected }) => {
    it('only fetches resolvable pages within the view budget', async () => {
      const lookups: string[] = [];
      server.use(
        http.get(`${TEST_BASE_URL}/api/knowledge/main/pages/general/sequence`, () =>
          HttpResponse.json(sequenceResponse([sequenceItem('links', { title: 'Link budget', body })], null)),
        ),
        http.get(`${TEST_BASE_URL}/api/knowledge/main/pages/:ref`, ({ params }) => {
          lookups.push(String(params.ref));
          return HttpResponse.json({ error: 'Not found' }, { status: 404 });
        }),
      );
      const { queryClient } = renderWithProviders(
        <KnowledgeSequenceView
          knowledgeKey="main"
          live={false}
          pageId="general"
          info={timelineInfo}
          onPageClick={navigation ? vi.fn() : undefined}
        />,
      );
      await screen.findByText('Link budget');
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(lookups).toHaveLength(expected);
      expect(lookups).not.toContain('Unresolved name');
    });
  });

  describe('when an item links one item of a page the view does not hold', () => {
    it('fetches the page part of the ref and opens that page at the item', async () => {
      server.use(
        http.get(`${TEST_BASE_URL}/api/knowledge/main/pages/general/sequence`, () =>
          HttpResponse.json(
            sequenceResponse(
              [sequenceItem('links', { title: 'Item link', body: 'See [[scope:docs#runbook@E-1]]' })],
              null,
            ),
          ),
        ),
        http.get(`${TEST_BASE_URL}/api/knowledge/main/pages/:ref`, ({ params }) =>
          params.ref === 'scope:docs#runbook'
            ? HttpResponse.json(pageResponse('runbook'))
            : HttpResponse.json({ error: 'Not found' }, { status: 404 }),
        ),
      );
      const onPageClick = vi.fn();
      renderWithProviders(
        <KnowledgeSequenceView
          knowledgeKey="main"
          live={false}
          pageId="general"
          info={timelineInfo}
          onPageClick={onPageClick}
        />,
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Runbook' }));
      expect(onPageClick).toHaveBeenCalledWith(expect.objectContaining({ id: 'runbook' }), 'E-1');
    });
  });
});

describe('Studio sequence pagination', () => {
  describe('when the first page refreshes after loading two more pages', () => {
    it('reanchors every loaded page without dropping displaced items', async () => {
      let refreshed = false;
      const cursors: Array<string | null> = [];
      server.use(
        http.get(`${TEST_BASE_URL}/api/knowledge/main/pages/general/sequence`, ({ request }) => {
          const cursor = new URL(request.url).searchParams.get('cursor');
          cursors.push(cursor);
          if (!cursor)
            return HttpResponse.json(
              refreshed ? sequencePage(['new', 'a'], 'shift1') : sequencePage(['a', 'b'], 'old1'),
            );
          if (cursor === 'shift1') return HttpResponse.json(sequencePage(['b', 'c'], 'shift2'));
          if (cursor === 'shift2') return HttpResponse.json(sequencePage(['d', 'e'], null));
          if (cursor === 'old1') return HttpResponse.json(sequencePage(['c', 'd'], 'old2'));
          return HttpResponse.json(sequencePage(['e'], null));
        }),
      );
      const { queryClient } = renderWithProviders(<Sequence />);
      await screen.findByText('a');
      fireEvent.click(screen.getByRole('button', { name: 'Load older items' }));
      await screen.findByText('c');
      fireEvent.click(screen.getByRole('button', { name: 'Load older items' }));
      await screen.findByText('e');
      refreshed = true;
      await act(async () => {
        await queryClient.refetchQueries({
          queryKey: ['knowledge', 'main', 'sequence', 'general', {}],
          exact: true,
        });
      });
      await waitFor(() => {
        for (const id of ['new', 'a', 'b', 'c', 'd', 'e']) expect(screen.getByText(id)).toBeTruthy();
        expect(queryClient.isFetching()).toBe(0);
      });
      expect(cursors).toContain('shift1');
      expect(cursors).toContain('shift2');
    });
  });

  describe('when the sequence orders by position and declares item types', () => {
    it('sends type filters, drops the date range and opens child pages', async () => {
      const queries: string[] = [];
      server.use(
        http.get(`${TEST_BASE_URL}/api/knowledge/main/pages/general/sequence`, ({ request }) => {
          queries.push(new URL(request.url).search);
          return HttpResponse.json(
            sequenceResponse(
              [
                sequenceItem('s1', {
                  occurredAt: null,
                  position: 'a',
                  body: null,
                  title: 'Check the order',
                  type: 'step',
                }),
                sequenceItem('page:approve', {
                  occurredAt: null,
                  position: 'b',
                  body: null,
                  title: 'Approve the refund',
                  pageId: 'approve',
                }),
              ],
              null,
            ),
          );
        }),
      );
      const onOpenPage = vi.fn();
      renderWithProviders(
        <Sequence
          info={{
            orderBy: 'position',
            itemSchema: { name: 'steps', schemaMissing: false, resolved: { types: { step: { label: 'Step' } } } },
          }}
          onOpenPage={onOpenPage}
        />,
      );
      await screen.findByText('Check the order');
      expect(screen.queryByLabelText('From')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Step' }));
      await waitFor(() => expect(queries.at(-1)).toBe('?type=step'));
      fireEvent.click(screen.getByRole('button', { name: 'Untyped' }));
      await waitFor(() => expect(queries.at(-1)).toBe('?untyped=true'));
      fireEvent.click(await screen.findByRole('button', { name: 'Approve the refund' }));
      expect(onOpenPage).toHaveBeenCalledWith('approve');
      expect(queries[0]).toBe('');
    });
  });
});
