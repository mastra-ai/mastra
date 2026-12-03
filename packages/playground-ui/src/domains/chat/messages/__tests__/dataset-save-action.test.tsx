// @vitest-environment jsdom
import type { DatasetRecord } from '@mastra/client-js';
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatasetSaveAction } from '../dataset-save-action';
import { SaveFullConversationAction } from '../save-full-conversation-action';
import { DatasetSaveProvider } from '@/domains/chat/context/dataset-save-context';
import type { DatasetSaveContextValue } from '@/domains/chat/context/dataset-save-context-value';
import { buildDataset } from '@/domains/datasets/components/__tests__/fixtures/datasets';
import { SaveAsDatasetItemDialog } from '@/domains/datasets/components/save-as-dataset-item-dialog';
import { renderWithProviders } from '@/test/render';
import { toast } from '@/utils/toast';

vi.mock('@/utils/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const support = buildDataset({ id: 'dataset-support', name: 'Support' });

/** A host as Studio composes it: it passes the datasets it loaded to each dialog's picker. */
function SaveHost({
  datasets = [support],
  onSaveItem,
  onLoadConversation,
  children,
}: Partial<Pick<DatasetSaveContextValue, 'onSaveItem' | 'onLoadConversation'>> & {
  datasets?: DatasetRecord[];
  children: ReactNode;
}) {
  return (
    <DatasetSaveProvider
      renderPicker={pick => (
        <SaveAsDatasetItemDialog.DatasetPicker
          datasets={datasets}
          value={pick.datasetId}
          onValueChange={pick.onDatasetIdChange}
        />
      )}
      isListedDataset={datasetId => datasets.some(dataset => dataset.id === datasetId)}
      onSaveItem={onSaveItem ?? vi.fn(async () => {})}
      onLoadConversation={onLoadConversation}
    >
      {children}
    </DatasetSaveProvider>
  );
}

const pickDataset = async (name: string) => {
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('combobox'));
  const option = within(await screen.findByRole('listbox')).getByRole('option', { name });
  await act(async () => {
    fireEvent.pointerDown(option, { pointerType: 'mouse' });
    fireEvent.click(option, { detail: 1 });
  });
};

const saveButton = () =>
  within(screen.getByRole('dialog')).getByRole<HTMLButtonElement>('button', { name: 'Save item' });

const message = (over: Partial<MastraDBMessage>): MastraDBMessage => ({
  id: 'msg-1',
  role: 'user',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  content: { format: 2, parts: [{ type: 'text', text: 'Where is my order?' }] },
  ...over,
});

describe('DatasetSaveAction', () => {
  describe('when the host offers no dataset save', () => {
    it('shows no save button', () => {
      renderWithProviders(<DatasetSaveAction messageText="Where is my order?" />);

      expect(screen.queryByRole('button', { name: 'Save to dataset' })).toBeNull();
    });
  });

  describe('when the user saves a message', () => {
    it('waits for a dataset, then saves the message into it', async () => {
      const onSaveItem = vi.fn(async () => {});
      renderWithProviders(
        <SaveHost onSaveItem={onSaveItem}>
          <DatasetSaveAction messageText="Where is my order?" />
        </SaveHost>,
      );

      fireEvent.click(screen.getByRole('button', { name: 'Save to dataset' }));
      expect(saveButton().disabled).toBe(true);
      await pickDataset('Support');
      fireEvent.click(saveButton());

      await waitFor(() =>
        expect(onSaveItem).toHaveBeenCalledWith('dataset-support', {
          input: 'Where is my order?',
          groundTruth: undefined,
        }),
      );
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });
  });

  describe('when saving the message is rejected', () => {
    it('says so and keeps the dialog open', async () => {
      renderWithProviders(
        <SaveHost onSaveItem={() => Promise.reject(new Error('Storage offline'))}>
          <DatasetSaveAction messageText="Where is my order?" />
        </SaveHost>,
      );

      fireEvent.click(screen.getByRole('button', { name: 'Save to dataset' }));
      await pickDataset('Support');
      fireEvent.click(saveButton());

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to save item: Storage offline'));
      expect(screen.getByRole('dialog')).toBeTruthy();
    });
  });
});

describe('when the user cancels a message save', () => {
  it('leaves the conversation save without a dataset to save into', async () => {
    renderWithProviders(
      <SaveHost onLoadConversation={async () => [message({})]}>
        <DatasetSaveAction messageText="Where is my order?" />
        <SaveFullConversationAction />
      </SaveHost>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Save to dataset' }));
    await pickDataset('Support');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Save full conversation to dataset' }));
    await screen.findByRole('dialog');

    expect(saveButton().disabled).toBe(true);
  });

  it('opens the message save again without a dataset to save into', async () => {
    renderWithProviders(
      <SaveHost>
        <DatasetSaveAction messageText="Where is my order?" />
      </SaveHost>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Save to dataset' }));
    await pickDataset('Support');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Save to dataset' }));

    expect(saveButton().disabled).toBe(true);
  });
});

describe('SaveFullConversationAction', () => {
  describe('when the host cannot load the conversation', () => {
    it('shows no button', () => {
      renderWithProviders(
        <SaveHost>
          <SaveFullConversationAction />
        </SaveHost>,
      );

      expect(screen.queryByRole('button', { name: 'Save full conversation to dataset' })).toBeNull();
    });
  });

  describe('when the user saves the conversation', () => {
    it('saves the messages before the last reply as the input, and that reply as the ground truth', async () => {
      const question = message({ id: 'msg-1', role: 'user' });
      const reply = message({
        id: 'msg-2',
        role: 'assistant',
        content: { format: 2, parts: [{ type: 'text', text: 'It ships today.' }] },
      });
      const onSaveItem = vi.fn(async () => {});
      renderWithProviders(
        <SaveHost onSaveItem={onSaveItem} onLoadConversation={async () => [question, reply]}>
          <SaveFullConversationAction />
        </SaveHost>,
      );

      fireEvent.click(screen.getByRole('button', { name: 'Save full conversation to dataset' }));
      await screen.findByRole('dialog');
      await pickDataset('Support');
      fireEvent.click(saveButton());

      await waitFor(() =>
        expect(onSaveItem).toHaveBeenCalledWith('dataset-support', {
          input: [expect.objectContaining({ id: 'msg-1', role: 'user' })],
          groundTruth: expect.objectContaining({ id: 'msg-2', role: 'assistant' }),
        }),
      );
    });
  });

  describe('when the conversation fails to load', () => {
    it('says so and opens no dialog', async () => {
      renderWithProviders(
        <SaveHost onLoadConversation={() => Promise.reject(new Error('Thread gone'))}>
          <SaveFullConversationAction />
        </SaveHost>,
      );

      fireEvent.click(screen.getByRole('button', { name: 'Save full conversation to dataset' }));

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to fetch thread messages: Thread gone'));
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });
});
