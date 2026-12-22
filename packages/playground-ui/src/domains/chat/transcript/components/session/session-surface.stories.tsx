import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, waitFor, within } from 'storybook/test';

import type { TimelineEntry } from '../../services/transcript';
import { SessionComposer } from '../composer/session-composer';
import { TranscriptEntries } from '../transcript-entries';
import { SessionSurface, TranscriptHistoryLoader } from './session-surface';
import { TooltipProvider } from '@/ds/components/Tooltip';

const turns = [
  ['Add a CSV export to the ledger.', 'The ledger page now has an Export button that downloads the rows as CSV.'],
  ['Quote the values too.', 'Every value is quoted now, so a comma no longer splits a row.'],
  ['Does it handle ten thousand rows?', 'Yes. It streams the rows, and ten thousand take about a second.'],
  ['Cover both with tests.', 'I added one test for quoted values and one for a long export. Both pass.'],
];

const START = Date.parse('2026-12-15T09:30:00.000Z');
const entries = turns.flatMap(([question = '', answer = ''], turn) =>
  [question, answer].map((value, index): TimelineEntry => {
    const id = `turn-${turn}-${index}`;
    return {
      kind: 'message',
      id,
      message: {
        id,
        role: index === 0 ? 'user' : 'assistant',
        createdAt: new Date(START + (turn * 2 + index) * 60_000),
        content: { format: 2, parts: [{ type: 'text', text: value }] },
      },
    };
  }),
);

const conversation = <TranscriptEntries entries={entries} restoredHistory onApprove={fn()} onRespond={fn()} />;

const meta = {
  title: 'AI/Transcript/Session Surface',
  component: SessionSurface,
  decorators: [
    Story => (
      <TooltipProvider>
        <div className="flex h-screen min-h-0 flex-col">
          <Story />
        </div>
      </TooltipProvider>
    ),
  ],
  args: {
    busy: false,
    preparing: false,
    tasks: [],
    loadMore: { hasMore: false, isLoading: false },
    composerLabel: 'Thread composer',
    className: '[--chat-column:44rem]',
    children: conversation,
    composer: (
      <SessionComposer
        onSubmit={event => event.preventDefault()}
        busy={false}
        images={[]}
        onRemoveImage={fn()}
        onAddFiles={fn()}
        input={{ variant: 'inline', placeholder: 'Ask Mastra Code' }}
        showAbort={false}
        sendDisabled
        onAbort={fn()}
      />
    ),
  },
  argTypes: {
    preparing: { description: "The thread's first messages are still loading, so placeholders cover the transcript." },
    tasks: { description: "The agent's task list, docked above the composer until every task is done." },
    loadMore: { description: 'Older messages load when the reader reaches the top.' },
    secondaryBar: { description: 'A bar over the transcript.' },
    contentOverlay: { description: "The host's layer over the conversation, such as the thread rail." },
  },
  parameters: {
    layout: 'fullscreen',
    docs: {
      story: { inline: false, height: '560px' },
      description: {
        component: "The body of a session's page: the transcript, the task list and the composer docked under it.",
      },
    },
  },
} satisfies Meta<typeof SessionSurface>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Conversation: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('region', { name: 'Conversation' })).toHaveAttribute('aria-busy', 'false');
    await waitFor(() => expect(canvas.getByText(/Both pass/)).toBeVisible());
  },
};

/** A session that opens: placeholders where the messages land, with the composer already there. */
export const OpeningSession: Story = {
  args: { preparing: true, children: null },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('region', { name: 'Conversation' })).toHaveAttribute('aria-busy', 'true');
    await expect(await canvas.findByRole('status', { name: 'Loading messages' })).toBeInTheDocument();
  },
};

/** The reader reached the top, and older messages are on their way. */
export const LoadingOlderMessages: Story = {
  args: {
    loadMore: { hasMore: true, isLoading: true },
    children: (
      <>
        <TranscriptHistoryLoader loading />
        {conversation}
      </>
    ),
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByLabelText('Loading older messages')).toBeInTheDocument();
  },
};

/** The agent keeps a task list while it works. */
export const WithTasks: Story = {
  args: {
    busy: true,
    tasks: [
      { id: 'route', content: 'Add the export route', activeForm: 'Adding the export route', status: 'completed' },
      { id: 'quote', content: 'Quote the values', activeForm: 'Quoting the values', status: 'in_progress' },
      { id: 'tests', content: 'Cover both with tests', activeForm: 'Covering both with tests', status: 'pending' },
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getByRole('region', { name: 'Current tasks' })).toBeVisible());
  },
};
