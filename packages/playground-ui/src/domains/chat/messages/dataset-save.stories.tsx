import type { DatasetRecord } from '@mastra/client-js';
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import type { Meta, StoryObj } from '@storybook/react-vite';
import type { ReactNode } from 'react';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { DatasetSaveAction } from './dataset-save-action';
import { SaveFullConversationAction } from './save-full-conversation-action';
import { DatasetSaveProvider } from '@/domains/chat/context/dataset-save-context';
import type { DatasetSavePick } from '@/domains/chat/context/dataset-save-context-value';
import { SaveAsDatasetItemDialog } from '@/domains/datasets/components/save-as-dataset-item-dialog';
import { Message, MessageActions } from '@/ds/components/Message';
import { TooltipProvider } from '@/ds/components/Tooltip';

const at = '2026-12-01T00:00:00.000Z';
const datasets: DatasetRecord[] = [
  { id: 'support', name: 'Support questions', version: 3, createdAt: at, updatedAt: at },
  { id: 'orders', name: 'Order lookups', version: 1, createdAt: at, updatedAt: at },
];

const QUESTION = 'Where is order 4812?';

const message = (id: string, role: 'user' | 'assistant', text: string): MastraDBMessage => ({
  id,
  role,
  createdAt: new Date(at),
  content: { format: 2, parts: [{ type: 'text', text }] },
});

const onSaveItem = fn(async () => {});
const onLoadConversation = fn(async () => [
  message('question', 'user', QUESTION),
  message('answer', 'assistant', 'It should arrive on Thursday.'),
]);
const onRetry = fn();

const pickers = {
  ready: ({ datasetId, onDatasetIdChange }: DatasetSavePick) => (
    <SaveAsDatasetItemDialog.DatasetPicker datasets={datasets} value={datasetId} onValueChange={onDatasetIdChange} />
  ),
  loading: () => <SaveAsDatasetItemDialog.DatasetPickerSkeleton />,
  failed: () => <SaveAsDatasetItemDialog.DatasetPickerError onRetry={onRetry} />,
};

/** The dataset save Studio's agent test chat provides (`StudioDatasetSaveProvider`), with spies in place of the client. */
function TestChat({ picker, children }: { picker: keyof typeof pickers; children: ReactNode }) {
  return (
    <TooltipProvider>
      <DatasetSaveProvider
        renderPicker={pickers[picker]}
        isListedDataset={id => datasets.some(dataset => dataset.id === id)}
        onSaveItem={onSaveItem}
        onLoadConversation={onLoadConversation}
      >
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 p-4">{children}</div>
      </DatasetSaveProvider>
    </TooltipProvider>
  );
}

const meta = {
  title: 'AI/Messages/Save to Dataset',
  component: DatasetSaveAction,
  args: { messageText: QUESTION },
  decorators: [
    (Story, { parameters }) => (
      <TestChat picker={parameters.picker ?? 'ready'}>
        <Story />
      </TestChat>
    ),
  ],
  render: args => (
    <>
      <Message
        from="user"
        footer={
          <MessageActions>
            <DatasetSaveAction {...args} />
          </MessageActions>
        }
      >
        {args.messageText}
      </Message>
      <Message from="assistant">It should arrive on Thursday.</Message>
      <SaveFullConversationAction />
    </>
  ),
  parameters: {
    layout: 'fullscreen',
    docs: {
      story: { inline: false, height: '560px' },
      description: {
        component:
          "Studio's agent test chat saves what was said as evaluation data: one message from its actions, or the whole conversation from the end of the thread. Both open the same dialog. Chats without a `DatasetSaveProvider` show neither.",
      },
    },
  },
} satisfies Meta<typeof DatasetSaveAction>;

export default meta;
type Story = StoryObj<typeof meta>;

const openDialog = async (canvasElement: HTMLElement, button: string) => {
  await userEvent.click(within(canvasElement).getByRole('button', { name: button }));
  const body = within(canvasElement.ownerDocument.body);
  const dialog = await body.findByRole('dialog', { name: 'Save to Dataset' });
  return { body, dialog: within(dialog) };
};

/** Where the two actions sit. */
export const Actions: Story = {};

/** The message is the input. Saving waits for a dataset. */
export const SaveMessage: Story = {
  play: async ({ canvasElement }) => {
    const { body, dialog } = await openDialog(canvasElement, 'Save to dataset');
    await expect(dialog.getByRole('button', { name: 'Save item' })).toBeDisabled();
    await userEvent.click(dialog.getByRole('combobox'));
    await userEvent.click(await body.findByRole('option', { name: /Support questions/ }));
    await waitFor(() => expect(dialog.getByRole('button', { name: 'Save item' })).toBeEnabled());
  },
};

/** The reply becomes the ground truth and everything before it the input. */
export const SaveConversation: Story = {
  play: async ({ canvasElement }) => {
    const { body, dialog } = await openDialog(canvasElement, 'Save full conversation to dataset');
    await userEvent.click(dialog.getByRole('combobox'));
    await userEvent.click(await body.findByRole('option', { name: /Support questions/ }));
    await userEvent.click(dialog.getByRole('button', { name: 'Save item' }));
    await waitFor(() => expect(body.queryByRole('dialog')).not.toBeInTheDocument());
    await expect(onSaveItem).toHaveBeenCalledWith('support', {
      input: [expect.objectContaining({ id: 'question' })],
      groundTruth: expect.objectContaining({ id: 'answer' }),
    });
  },
};

export const LoadingDatasets: Story = {
  parameters: { picker: 'loading' },
  play: async ({ canvasElement }) => {
    const { dialog } = await openDialog(canvasElement, 'Save to dataset');
    await expect(dialog.getByRole('button', { name: 'Save item' })).toBeDisabled();
  },
};

export const DatasetsFailed: Story = {
  parameters: { picker: 'failed' },
  play: async ({ canvasElement }) => {
    const { dialog } = await openDialog(canvasElement, 'Save to dataset');
    await userEvent.click(dialog.getByRole('button', { name: /retry|try again/i }));
    await expect(onRetry).toHaveBeenCalledOnce();
  },
};
