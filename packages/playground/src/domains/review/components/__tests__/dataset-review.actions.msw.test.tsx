import type { DatasetExperimentResult, MastraClient, UpdateExperimentResultParams } from '@mastra/client-js';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';

import { DatasetReview } from '../dataset-review';
import {
  DATASET_ID,
  dataset,
  experimentsResponse,
  makeResult,
  proposedTagsResponse,
  resultsResponse,
} from './fixtures/review-queue';
import {
  openModelPolicySettings,
  modelProviders,
} from '@/domains/datasets/components/__tests__/fixtures/model-providers';
import { emptyScoresResponse } from '@/domains/experiments/__tests__/fixtures/experiment-item-route';
import { noScorers } from '@/domains/experiments/components/__tests__/fixtures/target-registries';
import { metricsUnavailableCapabilities } from '@/pages/traces/__tests__/fixtures/traces';
import { server } from '@/test/msw-server';
import { renderWithProviders } from '@/test/render';

type ResultPatch = Pick<UpdateExperimentResultParams, 'resultId' | 'status' | 'tags'>;
type ClusterFailuresBody = Parameters<MastraClient['clusterFailures']>[0];

/**
 * Serves the experiment's results like the server does: listed by `status`, changed by PATCH. Records every PATCH,
 * and fails them all with `failPatches`.
 */
const serveResults = (initial: DatasetExperimentResult[], { failPatches = false } = {}) => {
  let stored = initial;
  const patches: ResultPatch[] = [];
  server.use(
    http.get(`*/api/datasets/${DATASET_ID}`, () => HttpResponse.json(dataset)),
    http.get('*/api/experiments', () => HttpResponse.json(experimentsResponse)),
    http.get('*/api/scores/run/:experimentId', () => HttpResponse.json(emptyScoresResponse)),
    http.get('*/api/datasets/:datasetId/experiments/:experimentId/results', ({ request }) => {
      const status = new URL(request.url).searchParams.get('status');
      return HttpResponse.json(resultsResponse(stored.filter(result => !status || result.status === status)));
    }),
    http.patch<{ resultId: string }, UpdateExperimentResultParams>(
      '*/api/datasets/:datasetId/experiments/:experimentId/results/:resultId',
      async ({ params, request }) => {
        if (failPatches) return HttpResponse.json({ error: 'storage is down' }, { status: 500 });
        const { status, tags } = await request.json();
        patches.push({ resultId: params.resultId, status, tags });
        stored = stored.map(result =>
          result.id === params.resultId
            ? { ...result, status: status === undefined ? result.status : status, tags: tags ?? result.tags }
            : result,
        );
        return HttpResponse.json(stored.find(result => result.id === params.resultId));
      },
    ),
  );
  return { patches };
};

/** What the open item's drawer loads besides the result. */
const serveDrawer = () => {
  server.use(
    http.get('*/api/scores/scorers', () => HttpResponse.json(noScorers)),
    http.get('*/api/observability/capabilities', () => HttpResponse.json(metricsUnavailableCapabilities)),
  );
};

const first = makeResult('r-1', 'first input');
const second = makeResult('r-2', 'second input');
const third = makeResult('r-3', 'third input');

const select = (itemId: string) => fireEvent.click(screen.getByRole('checkbox', { name: `Select result ${itemId}` }));

/** Opens a select and picks one of its options. */
const pickOption = async (select: HTMLElement, option: string) => {
  fireEvent.click(select);
  const optionElement = await screen.findByRole('option', { name: option });
  fireEvent.pointerDown(optionElement, { pointerType: 'mouse' });
  fireEvent.click(optionElement, { detail: 1 });
};

/** Opens a searchable field's list and picks the option; a provider's name starts with its logo and status. */
const chooseOption = async (field: HTMLElement, option: string) => {
  fireEvent.keyDown(field, { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name: name => name.endsWith(option) }));
};

const openMoreActions = async (action: string) => {
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: action }));
};

describe('DatasetReview bulk actions', () => {
  describe('when selected items are marked as reviewed', () => {
    it('saves each as complete, then drops them from the queue and clears the selection', async () => {
      const { patches } = serveResults([first, second, third]);
      renderWithProviders(<DatasetReview withFeedback datasetId={DATASET_ID} />);

      await screen.findByText(/first input/);
      select('item-r-1');
      select('item-r-2');
      fireEvent.click(screen.getByRole('button', { name: 'Mark as reviewed' }));

      await waitFor(() => expect(screen.queryByText(/first input/)).toBeNull());
      expect(screen.queryByText(/second input/)).toBeNull();
      expect(screen.getByText(/third input/)).toBeTruthy();
      expect(patches).toEqual([
        { resultId: 'r-1', status: 'complete' },
        { resultId: 'r-2', status: 'complete' },
      ]);
      expect(screen.queryByRole('button', { name: 'Mark as reviewed' })).toBeNull();
    });
  });

  describe('when marking as reviewed fails', () => {
    it('keeps the items and their selection so the user can retry', async () => {
      serveResults([first, second], { failPatches: true });
      renderWithProviders(<DatasetReview withFeedback datasetId={DATASET_ID} />);

      await screen.findByText(/first input/);
      select('item-r-1');
      const markReviewed = screen.getByRole<HTMLButtonElement>('button', { name: 'Mark as reviewed' });
      fireEvent.click(markReviewed);

      await waitFor(() => expect(markReviewed.disabled).toBe(false));
      expect(screen.getByText(/first input/)).toBeTruthy();
      expect(
        screen
          .getByRole<HTMLButtonElement>('checkbox', { name: 'Select result item-r-1' })
          .getAttribute('aria-checked'),
      ).toBe('true');
    });
  });

  describe('when selected items are removed from the queue', () => {
    it('clears their review status and drops them from the queue', async () => {
      const { patches } = serveResults([first, second]);
      renderWithProviders(<DatasetReview withFeedback datasetId={DATASET_ID} />);

      await screen.findByText(/first input/);
      select('item-r-1');
      await openMoreActions('Remove from queue');

      await waitFor(() => expect(screen.queryByText(/first input/)).toBeNull());
      expect(patches).toEqual([{ resultId: 'r-1', status: null }]);
      expect(screen.getByText(/second input/)).toBeTruthy();
    });
  });

  describe('when a tag is put on the selection', () => {
    it('offers the dataset tags and saves the tag on the items that lack it', async () => {
      const { patches } = serveResults([first, makeResult('r-2', 'second input', { tags: ['alpha'] })]);
      renderWithProviders(<DatasetReview withFeedback datasetId={DATASET_ID} />);

      await screen.findByText(/first input/);
      select('item-r-1');
      select('item-r-2');
      fireEvent.click(screen.getByRole('button', { name: 'Tag 2 items' }));
      expect(await screen.findByText('from-dataset')).toBeTruthy();

      const search = screen.getByPlaceholderText('Search or create tag');
      fireEvent.change(search, { target: { value: 'alpha' } });
      fireEvent.keyDown(search, { key: 'Enter' });

      await waitFor(() => expect(patches).toEqual([{ resultId: 'r-1', tags: ['alpha'] }]));
    });
  });
});

describe('DatasetReview tag analysis', () => {
  describe('when a model proposes tags for the selected items', () => {
    it('sends them with the known tags, then saves the accepted proposals on top of their tags', async () => {
      const { patches } = serveResults([makeResult('r-1', 'first input', { tags: ['existing'] }), second, third]);
      const analyses: ClusterFailuresBody[] = [];
      server.use(
        http.get('*/api/agents/providers', () => HttpResponse.json(modelProviders)),
        http.get('*/api/editor/builder/settings', () => HttpResponse.json(openModelPolicySettings)),
        http.get('*/api/editor/builder/models/available', () => HttpResponse.json(modelProviders)),
        http.get('*/api/observability/capabilities', () => HttpResponse.json(metricsUnavailableCapabilities)),
        http.post<never, ClusterFailuresBody>('*/api/datasets/cluster-failures', async ({ request }) => {
          analyses.push(await request.json());
          return HttpResponse.json(proposedTagsResponse);
        }),
      );
      renderWithProviders(<DatasetReview withFeedback datasetId={DATASET_ID} />);

      await screen.findByText(/first input/);
      select('item-r-1');
      select('item-r-2');
      await openMoreActions('Analyze');

      const analyzeDialog = await screen.findByRole('dialog', { name: 'Analyze Items' });
      expect(within(analyzeDialog).getByText('2 items will be analyzed')).toBeTruthy();
      await chooseOption(await within(analyzeDialog).findByRole('combobox', { name: 'Provider' }), 'OpenAI');
      await chooseOption(within(analyzeDialog).getByRole('combobox', { name: 'Model' }), 'gpt-4o');
      fireEvent.change(within(analyzeDialog).getByRole('textbox'), { target: { value: 'Focus on units' } });
      fireEvent.click(within(analyzeDialog).getByRole('button', { name: 'Analyze' }));

      const proposalsDialog = await screen.findByRole('dialog', { name: 'Review Proposed Tags' });
      expect(analyses).toHaveLength(1);
      expect(analyses[0]).toMatchObject({
        modelId: 'openai/gpt-4o',
        prompt: 'Focus on units',
        availableTags: ['existing', 'from-dataset'],
      });
      expect(analyses[0]?.items.map(item => [item.id, item.existingTags])).toEqual([
        ['r-1', ['existing']],
        ['r-2', undefined],
      ]);

      expect(within(proposalsDialog).getByText('2 of 2 proposals selected')).toBeTruthy();
      fireEvent.click(within(proposalsDialog).getByRole('checkbox', { name: 'Accept the tags proposed for r-2' }));
      fireEvent.click(within(proposalsDialog).getByRole('button', { name: 'Accept 1 proposals' }));

      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Review Proposed Tags' })).toBeNull());
      expect(patches).toEqual([{ resultId: 'r-1', tags: ['existing', 'wrong-unit'] }]);
    });
  });
});

describe('DatasetReview open item', () => {
  describe('when the host asks for an item, then for another', () => {
    it('opens the requested item over the one the user opened, and closes it once nothing is asked', async () => {
      serveResults([first, second, third]);
      serveDrawer();
      const { rerender } = renderWithProviders(<DatasetReview withFeedback featuredItemId="r-1" />);

      expect(await screen.findByRole('dialog', { name: 'Review item r-1' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Go to next result' }));
      expect(await screen.findByRole('dialog', { name: 'Review item r-2' })).toBeTruthy();

      rerender(<DatasetReview withFeedback featuredItemId="r-3" />);
      expect(await screen.findByRole('dialog', { name: 'Review item r-3' })).toBeTruthy();

      rerender(<DatasetReview withFeedback />);
      await waitFor(() => expect(screen.queryByRole('dialog', { name: /^Review item/ })).toBeNull());
    });
  });

  describe('when the open item is marked as reviewed from its drawer', () => {
    it('closes the drawer, saves the item as complete and drops it from the queue', async () => {
      const { patches } = serveResults([first, second]);
      serveDrawer();
      renderWithProviders(<DatasetReview withFeedback featuredItemId="r-1" />);

      const drawer = await screen.findByRole('dialog', { name: 'Review item r-1' });
      fireEvent.click(within(drawer).getByRole('button', { name: 'Mark as reviewed' }));

      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Review item r-1' })).toBeNull());
      await waitFor(() => expect(screen.queryByText(/first input/)).toBeNull());
      expect(patches).toEqual([{ resultId: 'r-1', status: 'complete' }]);
    });
  });

  describe('when a completed item is open', () => {
    it('offers no way to mark it as reviewed again', async () => {
      serveResults([first, makeResult('r-9', 'done input', { status: 'complete' })]);
      serveDrawer();
      renderWithProviders(<DatasetReview withFeedback />);

      await screen.findByText(/first input/);
      await pickOption(screen.getByRole('combobox', { name: 'Status' }), 'Completed');
      fireEvent.click(await screen.findByText(/done input/));

      const drawer = await screen.findByRole('dialog', { name: 'Review item r-9' });
      expect(within(drawer).queryByRole('button', { name: 'Mark as reviewed' })).toBeNull();
    });
  });
});

describe('DatasetReview filters', () => {
  describe('when a tag is picked, then the filters are reset', () => {
    it('lists only the items carrying the tag, then every item again', async () => {
      serveResults([makeResult('r-1', 'first input', { tags: ['alpha'] }), second]);
      renderWithProviders(<DatasetReview withFeedback />);

      await screen.findByText(/second input/);
      await pickOption(screen.getByRole('combobox', { name: 'Tags' }), 'alpha');

      await waitFor(() => expect(screen.queryByText(/second input/)).toBeNull());
      expect(screen.getByText(/first input/)).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
      expect(await screen.findByText(/second input/)).toBeTruthy();
    });
  });
});
