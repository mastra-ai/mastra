// @vitest-environment jsdom
import { MastraReactProvider } from '@mastra/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ChangeEvent, PropsWithChildren, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SaveAsDatasetItemDialog } from '../save-as-dataset-item-dialog';
import type { SaveAsDatasetItemInitialValues } from '../save-as-dataset-item-dialog';
import { buildDataset, buildDatasetItem, buildListDatasetsResponse } from './fixtures/datasets';
import { StudioSaveAsDatasetItemDialog } from './studio-save-as-dataset-item-dialog';
import { LinkComponentProvider } from '@/lib/framework';
import { Toaster, toast } from '@/lib/toast';
import { StubLink, stubLinkPaths } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { recordRequests } from '@/test/record-requests';

const BASE_URL = 'http://localhost:4111';

type CodeEditorProps = {
  value?: string;
  onChange?: (value: string) => void;
};

// @mastra/playground-ui is a heavy presentational dependency (CodeEditor,
// Select primitives) with its own dedicated tests; stub it as a
// thin seam so this suite can focus on the dialog's seeding and saving. The
// data hooks below are driven through the real @mastra/client-js + React Query
// stack via MSW. Select is a native <select> so tests can pick a dataset.
vi.mock('@/ds/components/Select', () => ({
  Select: ({
    children,
    value,
    onValueChange,
    disabled,
  }: PropsWithChildren<{ value?: string | null; onValueChange?: (value: string) => void; disabled?: boolean }>) => (
    <select
      aria-label="Dataset"
      value={value ?? ''}
      disabled={disabled}
      onChange={event => onValueChange?.(event.target.value)}
    >
      <option value="" />
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: PropsWithChildren) => <>{children}</>,
  SelectItem: ({ children, value }: PropsWithChildren<{ value: string }>) => <option value={value}>{children}</option>,
}));

vi.mock('@/ds/components/CodeEditor', () => ({
  CodeEditor: ({ value, onChange }: CodeEditorProps) => (
    <textarea
      value={value ?? ''}
      onChange={(event: ChangeEvent<HTMLTextAreaElement>) => onChange?.(event.target.value)}
    />
  ),
}));

beforeEach(() => {
  server.use(http.get(`${BASE_URL}/api/datasets`, () => HttpResponse.json(buildListDatasetsResponse())));
});

afterEach(() => {
  toast.dismiss();
  cleanup();
});

function noRetryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

const emptyValues: SaveAsDatasetItemInitialValues = { input: '{}', groundTruth: '' };

function wrap(children: ReactNode) {
  return (
    <MastraReactProvider baseUrl={BASE_URL}>
      <QueryClientProvider client={noRetryClient()}>{children}</QueryClientProvider>
    </MastraReactProvider>
  );
}

const dialog = (
  initialValues: SaveAsDatasetItemInitialValues = emptyValues,
  { isOpen = true, onClose = vi.fn() }: { isOpen?: boolean; onClose?: () => void } = {},
) => (
  <StudioSaveAsDatasetItemDialog
    initialValues={initialValues}
    breadcrumb={<span>Trace</span>}
    isOpen={isOpen}
    onClose={onClose}
  />
);

function renderDialog(initialValues?: SaveAsDatasetItemInitialValues, options?: { onClose?: () => void }) {
  return render(wrap(dialog(initialValues, options)));
}

function getEditors() {
  return screen.getAllByRole<HTMLTextAreaElement>('textbox');
}

describe('SaveAsDatasetItemDialog', () => {
  describe('when the host hands it the dataset picker', () => {
    it('saves through the host without a request of its own', async () => {
      const requests = recordRequests();
      const onAdd = vi.fn<(datasetId: string, item: unknown) => Promise<void>>(async () => {});
      render(
        wrap(
          <SaveAsDatasetItemDialog
            initialValues={{ input: '{"q":1}', groundTruth: '' }}
            breadcrumb={<span>Trace</span>}
            isOpen
            onClose={vi.fn()}
            picker={
              <SaveAsDatasetItemDialog.DatasetPicker
                datasets={buildListDatasetsResponse().datasets}
                value="dataset-1"
                onValueChange={vi.fn()}
              />
            }
            datasetId="dataset-1"
            onAdd={onAdd}
          />,
        ),
      );

      fireEvent.click(screen.getByRole('button', { name: 'Save item' }));

      await waitFor(() => expect(onAdd).toHaveBeenCalledWith('dataset-1', { input: { q: 1 } }));
      expect(requests).toEqual([]);
    });
  });

  describe('when the picked dataset leaves the list', () => {
    it('blocks saving until the user picks a listed dataset again', async () => {
      let listed = [buildDataset(), buildDataset({ id: 'dataset-2', name: 'Dataset 2' })];
      const addedTo = vi.fn<(datasetId: string) => void>();
      server.use(
        http.get(`${BASE_URL}/api/datasets`, () => HttpResponse.json(buildListDatasetsResponse(listed))),
        http.post(`${BASE_URL}/api/datasets/:datasetId/items`, ({ params }) => {
          addedTo(String(params.datasetId));
          return HttpResponse.json(buildDatasetItem({ datasetId: String(params.datasetId) }));
        }),
      );
      const queryClient = noRetryClient();
      render(
        <MastraReactProvider baseUrl={BASE_URL}>
          <QueryClientProvider client={queryClient}>
            {dialog({ input: '{"q":1}', groundTruth: '' })}
          </QueryClientProvider>
        </MastraReactProvider>,
      );
      await screen.findByRole('option', { name: 'Dataset 1' });
      fireEvent.change(screen.getByRole('combobox', { name: 'Dataset' }), { target: { value: 'dataset-1' } });

      // Deleted elsewhere: the next load no longer lists it.
      listed = [buildDataset({ id: 'dataset-2', name: 'Dataset 2' })];
      await act(() => queryClient.invalidateQueries());

      await waitFor(() => expect(screen.queryByRole('option', { name: 'Dataset 1' })).toBeNull());
      const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save item' });
      expect(save.disabled).toBe(true);
      const picker = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Dataset' });
      expect(picker.disabled).toBe(false);

      fireEvent.change(picker, { target: { value: 'dataset-2' } });
      fireEvent.click(save);

      await waitFor(() => expect(addedTo).toHaveBeenCalledWith('dataset-2'));
      expect(addedTo).not.toHaveBeenCalledWith('dataset-1');
    });
  });

  describe('when the datasets to pick from fail to load', () => {
    it('says so instead of waiting, and loads them again from "Try again"', async () => {
      let fail = true;
      server.use(
        http.get(`${BASE_URL}/api/datasets`, () =>
          fail
            ? HttpResponse.json({ error: 'Storage offline' }, { status: 500 })
            : HttpResponse.json(buildListDatasetsResponse()),
        ),
      );
      renderDialog();

      const alert = await screen.findByRole('alert');
      expect(within(alert).getByText('Could not load the datasets.')).toBeTruthy();

      fail = false;
      fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));

      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
      expect(screen.getByRole('combobox', { name: 'Dataset' })).toBeTruthy();
    });
  });

  describe('when the panel is open', () => {
    it('renders as a side panel dialog that closes from the header close button', async () => {
      const onClose = vi.fn();
      renderDialog(emptyValues, { onClose });

      expect(await screen.findByRole('dialog', { name: 'Save as Dataset Item' })).not.toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Close save as dataset item' }));

      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('seeds the editors from the initial values', () => {
      renderDialog({ input: '{"foo":1}', groundTruth: '{"answer":true}', trajectory: '{"steps":[]}' });

      expect(getEditors()[0].value).toBe('{"foo":1}');
      expect(getEditors()[1].value).toBe('{"answer":true}');
      expect(getEditors()[2].value).toBe('{"steps":[]}');
    });
  });

  describe('when the dialog is closed and then reopened with fresh values', () => {
    it('starts over from the new values', async () => {
      const { rerender } = renderDialog();
      fireEvent.change(getEditors()[0], { target: { value: 'manual input' } });

      rerender(wrap(dialog(emptyValues, { isOpen: false })));
      rerender(
        wrap(dialog({ input: '{"next":2}', groundTruth: '{"expected":"next"}', trajectory: '{"steps":["next"]}' })),
      );

      await waitFor(() => {
        expect(getEditors()[0].value).toBe('{"next":2}');
        expect(getEditors()[1].value).toBe('{"expected":"next"}');
        expect(getEditors()[2].value).toBe('{"steps":["next"]}');
      });
    });
  });

  it('renders a Tool Mocks editor and seeds it from the initial tool mocks', () => {
    renderDialog({
      ...emptyValues,
      toolMocks: '[{"toolName":"getWeather","args":{"city":"Seattle"},"output":{"temp":52}}]',
    });

    expect(screen.getByText('Tool Mocks (JSON array, optional)')).not.toBeNull();
    // Editors: 0=input, 1=groundTruth, 2=trajectory, 3=toolMocks
    expect(getEditors()[3].value).toBe('[{"toolName":"getWeather","args":{"city":"Seattle"},"output":{"temp":52}}]');
  });

  it('preserves user tool-mock edits across re-renders while the dialog stays open', async () => {
    const values = { ...emptyValues, toolMocks: '[{"toolName":"search","args":{},"output":"ok"}]' };
    const { rerender } = renderDialog(values);

    fireEvent.change(getEditors()[3], { target: { value: 'manual mocks' } });

    // A benign re-render with the same props must not clobber the user's edit.
    rerender(wrap(dialog(values)));

    await waitFor(() => {
      expect(getEditors()[3].value).toBe('manual mocks');
    });
  });

  describe('when the API rejects the item with schema errors', () => {
    it('shows them under the field they are about and keeps the panel open', async () => {
      server.use(
        http.post(`${BASE_URL}/api/datasets/:datasetId/items`, () =>
          HttpResponse.json(
            { error: 'Validation failed', field: 'input', errors: [{ path: '/city', message: 'Required' }] },
            { status: 400 },
          ),
        ),
      );
      const onClose = vi.fn();
      renderDialog({ input: '{"question":"hi"}', groundTruth: '' }, { onClose });

      await screen.findByRole('option', { name: 'Dataset 1' });
      fireEvent.change(screen.getByRole('combobox', { name: 'Dataset' }), { target: { value: 'dataset-1' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save item' }));

      expect(await screen.findByText(': Required')).not.toBeNull();
      expect(screen.getByText('input/city')).not.toBeNull();
      expect(onClose).not.toHaveBeenCalled();
    });
  });

  describe('when the item is saved', () => {
    it('shows a toast with a Go to dataset action that opens the new item in its dataset', async () => {
      server.use(
        http.post(`${BASE_URL}/api/datasets/:datasetId/items`, ({ params }) =>
          HttpResponse.json(buildDatasetItem({ id: 'item-42', datasetId: String(params.datasetId) })),
        ),
      );
      const navigate = vi.fn<(path: string) => void>();

      render(
        wrap(
          <LinkComponentProvider Link={StubLink} navigate={navigate} paths={stubLinkPaths}>
            <Toaster />
            {dialog({ input: '{"question":"hi"}', groundTruth: '' })}
          </LinkComponentProvider>,
        ),
      );

      await screen.findByRole('option', { name: 'Dataset 1' });
      fireEvent.change(screen.getByRole('combobox', { name: 'Dataset' }), { target: { value: 'dataset-1' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save item' }));

      expect(await screen.findByText('Added to "Dataset 1"')).not.toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Go to dataset' }));

      expect(navigate).toHaveBeenCalledWith('/datasets/dataset-1/items/item-42');
      // The action closes the toast, and sonner unmounts it on a 200ms timer. Wait for it here so the
      // timer can't fire after jsdom is torn down and fail the shard with `window is not defined`.
      await waitFor(() => expect(screen.queryByText('Added to "Dataset 1"')).toBeNull());
    });

    it('omits the Go to dataset action when the app has no dataset item route', async () => {
      server.use(http.post(`${BASE_URL}/api/datasets/:datasetId/items`, () => HttpResponse.json(buildDatasetItem())));

      render(
        wrap(
          <LinkComponentProvider
            Link={StubLink}
            navigate={vi.fn()}
            paths={{ ...stubLinkPaths, datasetItemLink: () => '' }}
          >
            <Toaster />
            {dialog({ input: '{"question":"hi"}', groundTruth: '' })}
          </LinkComponentProvider>,
        ),
      );

      await screen.findByRole('option', { name: 'Dataset 1' });
      fireEvent.change(screen.getByRole('combobox', { name: 'Dataset' }), { target: { value: 'dataset-1' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save item' }));

      expect(await screen.findByText('Added to "Dataset 1"')).not.toBeNull();
      expect(screen.queryByRole('button', { name: 'Go to dataset' })).toBeNull();
    });
  });
});
