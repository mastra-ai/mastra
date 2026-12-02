// @vitest-environment jsdom
import { useDatasetMutations } from '@mastra/react/hooks/datasets';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';

import { EditDatasetForm } from '../edit-dataset-form';
import { buildDataset } from './fixtures/datasets';
import { itemScorers } from './fixtures/item-scorers';
import { useScorers } from '@/domains/scores/hooks';
import { getMultiSelectValues, setMultiSelectValues } from '@/test/mock-combobox-helpers';
import { server } from '@/test/msw-server';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

vi.mock('@/ds/components/Combobox', () => import('@/test/mock-combobox'));

vi.mock('@/utils/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const SCORERS_PLACEHOLDER = 'Select scorers';

function setupHandlers() {
  const updateBodies: Array<Record<string, unknown>> = [];

  server.use(
    http.get(`${TEST_BASE_URL}/api/agents`, () => HttpResponse.json({})),
    http.get(`${TEST_BASE_URL}/api/workflows`, () => HttpResponse.json({})),
    http.get(`${TEST_BASE_URL}/api/scores/scorers`, () => HttpResponse.json(itemScorers)),
    http.patch(`${TEST_BASE_URL}/api/datasets/:datasetId`, async ({ request }) => {
      updateBodies.push((await request.json()) as Record<string, unknown>);
      return HttpResponse.json(buildDataset({ id: 'ds-1' }));
    }),
  );

  return { updateBodies };
}

/** The scorers field as a host renders it: the host loads the scorers and picks the field's state. */
function StudioScorersField() {
  const { data, isLoading } = useScorers();
  if (isLoading || !data) return <EditDatasetForm.ScorersSkeleton />;
  return <EditDatasetForm.Scorers scorers={data} />;
}

/** The form as a host renders it: the host saves through its own client. */
function StudioEditDatasetForm({ scorerIds, onDone }: { scorerIds: string[]; onDone: () => void }) {
  const { updateDataset } = useDatasetMutations();
  return (
    <EditDatasetForm
      dataset={{ name: 'Dataset 1', scorerIds }}
      onSave={async changes => {
        await updateDataset.mutateAsync({ datasetId: 'ds-1', ...changes });
      }}
      onDone={onDone}
    >
      <StudioScorersField />
      <EditDatasetForm.Schemas workflows={{}} onLoadWorkflowSchema={vi.fn()} />
    </EditDatasetForm>
  );
}

async function renderForm(scorerIds: string[]) {
  const onSuccess = vi.fn();
  renderWithProviders(<StudioEditDatasetForm scorerIds={scorerIds} onDone={onSuccess} />);
  await waitFor(() => expect(screen.getByRole('option', { name: 'Quality scorer' })).toBeDefined());
  return { onSuccess };
}

const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

describe('EditDatasetForm', () => {
  describe('when the host hands it the scorers and workflows', () => {
    it('sends no request of its own', () => {
      const requests = recordRequests();

      renderWithProviders(
        <EditDatasetForm dataset={{ name: 'Dataset 1' }} onSave={vi.fn()} onDone={vi.fn()}>
          <EditDatasetForm.Scorers scorers={itemScorers} />
          <EditDatasetForm.Schemas workflows={{}} onLoadWorkflowSchema={vi.fn()} />
        </EditDatasetForm>,
      );

      expect(screen.getByRole('button', { name: 'Save changes' })).toBeDefined();
      expect(requests).toEqual([]);
    });
  });

  describe('given a dataset that already has default scorers', () => {
    it('shows the existing default scorers pre-selected', async () => {
      setupHandlers();
      await renderForm(['quality']);

      expect(getMultiSelectValues(SCORERS_PLACEHOLDER)).toEqual(['quality']);
    });

    it('sends the extended list when the user adds a scorer', async () => {
      const { updateBodies } = setupHandlers();
      const { onSuccess } = await renderForm(['quality']);

      setMultiSelectValues(SCORERS_PLACEHOLDER, ['quality', 'stored-judge']);
      save();

      await waitFor(() => expect(onSuccess).toHaveBeenCalled());
      expect(updateBodies[0].scorerIds).toEqual(['quality', 'stored-judge']);
    });

    it('sends scorerIds: null when the user clears every scorer', async () => {
      const { updateBodies } = setupHandlers();
      const { onSuccess } = await renderForm(['quality']);

      setMultiSelectValues(SCORERS_PLACEHOLDER, []);
      save();

      await waitFor(() => expect(onSuccess).toHaveBeenCalled());
      expect(updateBodies[0].scorerIds).toBeNull();
    });
  });
});
