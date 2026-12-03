// @vitest-environment jsdom
import type { AddDatasetItemParams } from '@mastra/client-js';
import { DatasetSaveAction, SaveFullConversationAction } from '@mastra/playground-ui/domains/chat';
import { MastraReactProvider } from '@mastra/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { toast } from 'sonner';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { StudioDatasetSaveProvider } from '../studio-dataset-save-provider';
import { AGENT_ID, THREAD_ID, answeredConversation, noDatasets, savedItem, twoDatasets } from './fixtures/dataset-save';
import { server } from '@/test/msw-server';

const BASE_URL = 'http://localhost:4111';

// CodeMirror doesn't run in jsdom; a textarea stands in for the JSON editors.
vi.mock('@mastra/playground-ui/components/CodeEditor', () => ({
  CodeEditor: ({ value, onChange }: { value: string; onChange?: (value: string) => void }) => (
    <textarea value={value} onChange={event => onChange?.(event.target.value)} />
  ),
}));

// Base UI's Select dispatches PointerEvents, which jsdom lacks.
beforeAll(() => {
  if (window.PointerEvent === undefined) {
    Object.defineProperty(window, 'PointerEvent', { value: window.MouseEvent, configurable: true });
  }
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

type SavedRequest = { datasetId: string; body: Omit<AddDatasetItemParams, 'datasetId'> };

/** `datasets` answers each request for the datasets list. */
function mockServer({ datasets = () => HttpResponse.json(twoDatasets) }: { datasets?: () => Response } = {}) {
  const datasetRequests = vi.fn<() => void>();
  const threadRequests = vi.fn<(agentId: string | null) => void>();
  const saved: SavedRequest[] = [];

  server.use(
    http.get(`${BASE_URL}/api/datasets`, () => {
      datasetRequests();
      return datasets();
    }),
    http.get(`${BASE_URL}/api/memory/threads/:threadId/messages`, ({ request, params }) => {
      threadRequests(new URL(request.url).searchParams.get('agentId'));
      return params.threadId === THREAD_ID
        ? HttpResponse.json(answeredConversation)
        : HttpResponse.json({ error: 'not found' }, { status: 404 });
    }),
    http.post<{ datasetId: string }, SavedRequest['body']>(
      `${BASE_URL}/api/datasets/:datasetId/items`,
      async ({ params, request }) => {
        saved.push({ datasetId: params.datasetId, body: await request.json() });
        return HttpResponse.json(savedItem);
      },
    ),
  );

  return { datasetRequests, threadRequests, saved };
}

function renderChat({ requestContext }: { requestContext?: Record<string, unknown> } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MastraReactProvider baseUrl={BASE_URL}>
      <QueryClientProvider client={queryClient}>
        <StudioDatasetSaveProvider threadId={THREAD_ID} agentId={AGENT_ID} requestContext={requestContext}>
          <DatasetSaveAction messageText="What is the capital of France?" />
          <SaveFullConversationAction />
        </StudioDatasetSaveProvider>
      </QueryClientProvider>
    </MastraReactProvider>,
  );
}

const openMessageDialog = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Save to dataset' }));
  return screen.findByRole('dialog', { name: 'Save to Dataset' });
};

const openConversationDialog = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Save full conversation to dataset' }));
  return screen.findByRole('dialog', { name: 'Save to Dataset' });
};

const pickDataset = async (dialog: HTMLElement, name: string) => {
  fireEvent.click(await within(dialog).findByRole('combobox'));
  const option = await screen.findByRole('option', { name });
  // Base UI's Select only commits a click that follows a pointerdown on the item.
  fireEvent.pointerDown(option, { pointerType: 'mouse' });
  fireEvent.click(option, { detail: 1 });
  await waitFor(() => expect(within(dialog).getByRole('combobox').textContent).toContain(name));
};

const saveButton = (dialog: HTMLElement) =>
  within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Save item' });

const editors = (dialog: HTMLElement) => within(dialog).getAllByRole<HTMLTextAreaElement>('textbox');

/** A JSON value as the server receives it: dates and other non-JSON values become strings. */
const overTheWire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

describe('StudioDatasetSaveProvider', () => {
  describe('when the dialog has not been opened', () => {
    it('does not load the datasets', async () => {
      const { datasetRequests } = mockServer();
      renderChat();

      await screen.findByRole('button', { name: 'Save to dataset' });
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(datasetRequests).not.toHaveBeenCalled();
    });
  });

  describe('when the datasets are still loading', () => {
    it('shows the loading skeleton in the dialog', async () => {
      let release = () => {};
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      server.use(
        http.get(`${BASE_URL}/api/datasets`, async () => {
          await gate;
          return HttpResponse.json(twoDatasets);
        }),
      );
      renderChat();

      const dialog = await openMessageDialog();

      expect(within(dialog).getByRole('status', { name: 'Loading datasets' })).toBeTruthy();
      release();
    });
  });

  describe('when the datasets fail to load', () => {
    it('says they could not be loaded', async () => {
      mockServer({ datasets: () => HttpResponse.json({ error: 'boom' }, { status: 500 }) });
      renderChat();

      const dialog = await openMessageDialog();

      const alert = await within(dialog).findByRole('alert', {}, { timeout: 5000 });
      expect(alert.textContent).toContain('Could not load datasets.');
    });

    it('shows the form once "Try again" loads them', async () => {
      // The client retries a failed request on its own, so the server stays down until the user retries.
      let serverDown = true;
      mockServer({
        datasets: () =>
          serverDown ? HttpResponse.json({ error: 'boom' }, { status: 500 }) : HttpResponse.json(twoDatasets),
      });
      renderChat();
      const dialog = await openMessageDialog();
      const retry = await within(dialog).findByRole('button', { name: 'Try again' }, { timeout: 5000 });

      serverDown = false;
      fireEvent.click(retry);

      expect(await within(dialog).findByRole('combobox')).toBeTruthy();
    });
  });

  describe('when there are no datasets', () => {
    it('says there is nothing to save to', async () => {
      mockServer({ datasets: () => HttpResponse.json(noDatasets) });
      renderChat();

      const dialog = await openMessageDialog();

      expect(await within(dialog).findByText(/No datasets available/)).toBeTruthy();
    });
  });

  describe('when a message is saved to a dataset', () => {
    it('saves the message with the chat request context to the picked dataset', async () => {
      const { saved } = mockServer();
      renderChat({ requestContext: { tenant: 'acme' } });
      const dialog = await openMessageDialog();

      await pickDataset(dialog, 'Regressions');
      fireEvent.click(saveButton(dialog));

      await waitFor(() => expect(saved).toHaveLength(1));
      expect(saved[0]).toEqual({
        datasetId: 'dataset-regressions',
        body: { input: 'What is the capital of France?', requestContext: { tenant: 'acme' } },
      });
    });

    it('closes the dialog and confirms the save', async () => {
      mockServer();
      const toastSuccess = vi.spyOn(toast, 'success');
      renderChat();
      const dialog = await openMessageDialog();

      await pickDataset(dialog, 'Regressions');
      fireEvent.click(saveButton(dialog));

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(toastSuccess).toHaveBeenCalledWith('Item saved to "Regressions"', expect.anything());
    });
  });

  describe('when the server refuses the item', () => {
    it('keeps the dialog open and reports why', async () => {
      mockServer();
      server.use(
        http.post(`${BASE_URL}/api/datasets/:datasetId/items`, () =>
          HttpResponse.json({ error: 'Input does not match the schema' }, { status: 400 }),
        ),
      );
      const toastError = vi.spyOn(toast, 'error');
      renderChat();
      const dialog = await openMessageDialog();

      await pickDataset(dialog, 'Golden answers');
      fireEvent.click(saveButton(dialog));

      await waitFor(() =>
        expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/^Failed to save item: /), expect.anything()),
      );
      expect(screen.getByRole('dialog', { name: 'Save to Dataset' })).toBeTruthy();
    });
  });

  describe('when the input is not valid JSON', () => {
    it('does not save the item', async () => {
      const { saved } = mockServer();
      const toastError = vi.spyOn(toast, 'error');
      renderChat();
      const dialog = await openMessageDialog();

      await pickDataset(dialog, 'Golden answers');
      fireEvent.change(editors(dialog)[0], { target: { value: '{ not json' } });
      fireEvent.click(saveButton(dialog));

      await waitFor(() => expect(toastError).toHaveBeenCalledWith('Input must be valid JSON', expect.anything()));
      expect(saved).toHaveLength(0);
    });
  });

  describe('when the full conversation is saved', () => {
    it("loads the thread through the agent's memory", async () => {
      const { threadRequests } = mockServer();
      renderChat();

      await openConversationDialog();

      expect(threadRequests).toHaveBeenCalledWith(AGENT_ID);
    });

    it('saves the messages before the last reply as input and that reply as ground truth', async () => {
      const { saved } = mockServer();
      renderChat();
      const dialog = await openConversationDialog();

      await pickDataset(dialog, 'Golden answers');
      fireEvent.click(saveButton(dialog));

      await waitFor(() => expect(saved).toHaveLength(1));
      const [question, answer] = answeredConversation.messages;
      expect(saved[0].body).toEqual({ input: overTheWire([question]), groundTruth: overTheWire(answer) });
    });
  });
});
