import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { DatasetSaveAction, SaveFullConversationAction } from '@mastra/playground-ui/domains/chat';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { buildDataset, buildDatasetItem, buildListDatasetsResponse } from '../../__tests__/fixtures/datasets';
import { StudioDatasetSaveProvider } from '../studio-dataset-save-provider';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('@mastra/playground-ui/utils/toast', () => ({ toast }));

const support = buildDataset({ id: 'dataset-support', name: 'Support' });
const billing = buildDataset({ id: 'dataset-billing', name: 'Billing' });

const message = (over: Partial<MastraDBMessage>): MastraDBMessage => ({
  id: 'msg-1',
  role: 'user',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  content: { format: 2, parts: [{ type: 'text', text: 'Where is my order?' }] },
  ...over,
});

/** Records the items Studio adds to the support dataset. */
function recordAddedItems() {
  const bodies: unknown[] = [];
  server.use(
    http.post(`${TEST_BASE_URL}/api/datasets/dataset-support/items`, async ({ request }) => {
      bodies.push(await request.json());
      return HttpResponse.json(buildDatasetItem({ datasetId: 'dataset-support' }));
    }),
  );
  return bodies;
}

const renderTestChat = (requestContext?: Record<string, unknown>) =>
  renderWithProviders(
    <StudioDatasetSaveProvider threadId="thread-1" agentId="agent-1" requestContext={requestContext}>
      <DatasetSaveAction messageText="Where is my order?" />
      <SaveFullConversationAction />
    </StudioDatasetSaveProvider>,
  );

const pickDataset = async (name: string) => {
  const dialog = screen.getByRole('dialog');
  // The field waits for the datasets Studio loads.
  await waitFor(() => expect(within(dialog).getByRole('combobox').getAttribute('aria-busy')).toBeNull());
  fireEvent.click(within(dialog).getByRole('combobox'));
  const option = within(await screen.findByRole('listbox')).getByRole('option', { name });
  await act(async () => {
    fireEvent.pointerDown(option, { pointerType: 'mouse' });
    fireEvent.click(option, { detail: 1 });
  });
};

const saveItem = () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Save item' }));

describe('StudioDatasetSaveProvider', () => {
  describe('when the user saves a message of the test chat', () => {
    it('adds it to the picked dataset with the agent request context', async () => {
      server.use(
        http.get(`${TEST_BASE_URL}/api/datasets`, () => HttpResponse.json(buildListDatasetsResponse([support]))),
      );
      const added = recordAddedItems();
      renderTestChat({ tenant: 'acme' });

      fireEvent.click(screen.getByRole('button', { name: 'Save to dataset' }));
      await pickDataset('Support');
      saveItem();

      await waitFor(() => expect(added).toEqual([{ input: 'Where is my order?', requestContext: { tenant: 'acme' } }]));
      expect(toast.success).toHaveBeenCalledWith('Item saved to "Support"');
    });
  });

  describe('when the user saves the whole conversation', () => {
    it('loads the thread and saves the last reply as the ground truth', async () => {
      server.use(
        http.get(`${TEST_BASE_URL}/api/datasets`, () => HttpResponse.json(buildListDatasetsResponse([support]))),
        http.get(`${TEST_BASE_URL}/api/memory/threads/thread-1/messages`, () =>
          HttpResponse.json({
            messages: [
              message({ id: 'msg-1', role: 'user' }),
              message({
                id: 'msg-2',
                role: 'assistant',
                content: { format: 2, parts: [{ type: 'text', text: 'Today.' }] },
              }),
            ],
          }),
        ),
      );
      const added = recordAddedItems();
      renderTestChat();

      fireEvent.click(screen.getByRole('button', { name: 'Save full conversation to dataset' }));
      await screen.findByRole('dialog');
      await pickDataset('Support');
      saveItem();

      await waitFor(() =>
        expect(added).toEqual([
          {
            input: [expect.objectContaining({ id: 'msg-1', role: 'user' })],
            groundTruth: expect.objectContaining({ id: 'msg-2', role: 'assistant' }),
          },
        ]),
      );
    });
  });

  describe('when the user cancels a message save, then saves the whole conversation', () => {
    it('asks for a dataset again', async () => {
      server.use(
        http.get(`${TEST_BASE_URL}/api/datasets`, () => HttpResponse.json(buildListDatasetsResponse([support]))),
        http.get(`${TEST_BASE_URL}/api/memory/threads/thread-1/messages`, () =>
          HttpResponse.json({ messages: [message({ id: 'msg-1', role: 'user' })] }),
        ),
      );
      renderTestChat();

      fireEvent.click(screen.getByRole('button', { name: 'Save to dataset' }));
      await pickDataset('Support');
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      fireEvent.click(screen.getByRole('button', { name: 'Save full conversation to dataset' }));
      const dialog = await screen.findByRole('dialog');

      expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Save item' }).disabled).toBe(true);
    });
  });

  describe('when the datasets are still loading', () => {
    it('shows the dataset field loading, with nothing to save into', async () => {
      server.use(http.get(`${TEST_BASE_URL}/api/datasets`, () => new Promise<never>(() => {})));
      renderTestChat();

      fireEvent.click(screen.getByRole('button', { name: 'Save to dataset' }));

      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByRole('combobox').getAttribute('aria-busy')).toBe('true');
      expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Save item' }).disabled).toBe(true);
    });
  });

  describe('when a later page of datasets fails to load', () => {
    it('keeps the loaded datasets pickable and loads the others on retry', async () => {
      let failing = true;
      server.use(
        http.get(`${TEST_BASE_URL}/api/datasets`, ({ request }) => {
          if (new URL(request.url).searchParams.get('page') === '0') {
            const first = buildListDatasetsResponse([support]);
            return HttpResponse.json({ ...first, pagination: { ...first.pagination, total: 2, hasMore: true } });
          }
          return failing
            ? HttpResponse.json({ error: 'Storage offline' }, { status: 500 })
            : HttpResponse.json(buildListDatasetsResponse([billing]));
        }),
      );
      renderTestChat();

      fireEvent.click(screen.getByRole('button', { name: 'Save to dataset' }));
      const dialog = await screen.findByRole('dialog');
      // The client retries a failed read itself before the page reports it.
      expect(await within(dialog).findByText('Some datasets could not be loaded.', {}, { timeout: 3000 })).toBeTruthy();
      await pickDataset('Support');
      expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Save item' }).disabled).toBe(false);

      failing = false;
      fireEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));

      await waitFor(() => expect(within(dialog).queryByText('Some datasets could not be loaded.')).toBeNull());
      fireEvent.click(within(dialog).getByRole('combobox'));
      expect(within(await screen.findByRole('listbox')).getByRole('option', { name: 'Billing' })).toBeTruthy();
    });
  });

  describe('when the datasets fail to load', () => {
    it('says so and loads them again on retry', async () => {
      let failing = true;
      server.use(
        http.get(`${TEST_BASE_URL}/api/datasets`, () =>
          failing
            ? HttpResponse.json({ error: 'Storage offline' }, { status: 500 })
            : HttpResponse.json(buildListDatasetsResponse([support])),
        ),
      );
      renderTestChat();

      fireEvent.click(screen.getByRole('button', { name: 'Save to dataset' }));
      const dialog = await screen.findByRole('dialog');
      expect(await within(dialog).findByText('Could not load the datasets.')).toBeTruthy();
      failing = false;
      fireEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));

      expect(await within(dialog).findByRole('combobox')).toBeTruthy();
    });
  });
});
