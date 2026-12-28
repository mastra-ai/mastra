import type { MastraDBMessage, MastraMessagePart } from '@mastra/core/agent-controller';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import type { MessageEntry, TimelineEntry } from '../services/transcript';
import { ActivityLine } from './activity-line/activity-line';
import { SESSION_OWNER_SIGNAL_TAG } from './signals';
import { TranscriptEntries } from './transcript-entries';
import { TooltipProvider } from '@/ds/components/Tooltip';

type Content = MastraDBMessage['content'];

const START = Date.parse('2026-12-15T09:30:00.000Z');
const MINUTE = 60_000;

const viewer = { id: 'user-dana', name: 'Dana Ruiz' };
const priya = { id: 'user-priya', name: 'Priya Shah' };

function entry(
  id: string,
  role: MastraDBMessage['role'],
  parts: MastraMessagePart[],
  { minute = 0, content, ...rest }: Partial<MessageEntry> & { minute?: number; content?: Partial<Content> } = {},
): MessageEntry {
  return {
    kind: 'message',
    id,
    message: { id, role, createdAt: new Date(START + minute * MINUTE), content: { format: 2, parts, ...content } },
    ...rest,
  };
}

const text = (value: string): MastraMessagePart => ({ type: 'text', text: value });

const call = (
  toolCallId: string,
  toolName: string,
  args: Record<string, string>,
  result?: string,
): MastraMessagePart => ({
  type: 'tool-invocation',
  toolInvocation:
    result === undefined
      ? { state: 'call', toolCallId, toolName, args }
      : { state: 'result', toolCallId, toolName, args, result },
});

const question = entry('question', 'user', [text('Why does the CSV export drop rows with a comma?')], {
  content: { providerMetadata: { mastra: { author: viewer } } },
});

const investigation = [
  call('search', 'search_content', { pattern: 'toCsv' }, 'src/export/csv.ts:12'),
  call('read', 'view', { path: 'src/export/csv.ts' }, 'export const toCsv = rows => rows.join(",");'),
];

const REPLY =
  'Values are joined without quotes, so a comma splits the row. I now quote every value in `src/export/csv.ts`.';

const answer = entry(
  'answer',
  'assistant',
  [
    ...investigation,
    call('edit', 'string_replace_lsp', { path: 'src/export/csv.ts' }, 'Replaced 1 occurrence'),
    text(REPLY),
  ],
  {
    minute: 1,
    content: {
      metadata: {
        modelId: 'anthropic/claude-sonnet-4-5',
        credentialLabel: 'Claude Pro/Max',
        credentialOwnerId: viewer.id,
      },
    },
  },
);

const meta = {
  title: 'AI/Transcript',
  component: TranscriptEntries,
  decorators: [
    Story => (
      <TooltipProvider>
        <div className="mx-auto w-full max-w-3xl p-4">
          <Story />
        </div>
      </TooltipProvider>
    ),
  ],
  args: {
    entries: [question, answer],
    viewerId: viewer.id,
    owner: viewer,
    onApprove: fn(),
    onRespond: fn(),
  },
  argTypes: {
    running: { description: 'The agent is working on the last turn.' },
    viewerId: { description: "The signed-in user. Anyone else's message gets their avatar." },
    owner: { description: 'Whose personal credentials the thread runs on, to name them under a reply.' },
    tail: { description: "The live turn's last row: the activity line." },
  },
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          'The conversation of a Factory session, personal, on a card or with a managed agent. Factory plugs in its own cards for what acts on its backend, such as approvals and plans; these are the rows every host shares.',
      },
    },
  },
} satisfies Meta<typeof TranscriptEntries>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A finished turn: the work folds into one line, and the reply names the model and whose key it ran on. */
export const FinishedTurn: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Your Claude Pro/Max')).toBeInTheDocument();
    await expect(canvas.queryByRole('group', { name: 'Tool: view' })).not.toBeInTheDocument();
    const [work] = canvas.getAllByRole('button', { expanded: false });
    if (!work) throw new Error('The turn shows no line for its work');
    await userEvent.click(work);
    await waitFor(() => expect(canvas.getByRole('group', { name: 'Tool: view' })).toBeVisible());
  },
};

/** While the agent works, its line says what it is doing now. */
export const WorkingTurn: Story = {
  args: {
    entries: [
      question,
      entry('working', 'assistant', [...investigation, call('test', 'execute_command', { command: 'pnpm test csv' })], {
        minute: 1,
        streaming: true,
      }),
    ],
    running: true,
  },
  render: args => (
    <TranscriptEntries
      {...args}
      tail={stretchLive => <ActivityLine entries={args.entries} busy runsStarted={1} stretchLive={stretchLive} />}
    />
  ),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getAllByText(/pnpm test csv/)[0]).toBeVisible();
  },
};

/** The run was sent and nothing has come back yet. */
export const WaitingForFirstWords: Story = {
  args: { entries: [question], running: true },
  render: WorkingTurn.render,
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('Thinking')).toBeInTheDocument();
  },
};

/** In a shared thread, other people's messages carry their avatar, and Slack's say where they came from. */
export const SharedThread: Story = {
  args: {
    entries: [
      question,
      answer,
      entry('from-priya', 'user', [text('Does the import side need the same fix?')], {
        minute: 3,
        content: { providerMetadata: { mastra: { author: priya } } },
      }),
      entry('from-slack', 'user', [text('Customers are asking when this ships.')], {
        minute: 4,
        content: {
          providerMetadata: {
            mastra: { channels: { slack: { author: { userId: 'U042', fullName: 'Lee Park' } } } },
          },
        },
      }),
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByLabelText('Sent by Priya Shah')).toBeVisible();
    await expect(canvas.getByLabelText('Sent from Slack')).toHaveTextContent('Lee Park');
    await expect(canvas.queryByLabelText('Sent by Dana Ruiz')).not.toBeInTheDocument();
  },
};

const steer = (id: string, value: string, deliveryStatus: MessageEntry['deliveryStatus']) =>
  entry(id, 'user', [text(value)], { minute: 2, steer: true, deliveryStatus });

/** Messages sent while the agent works, each saying whether the agent got it. */
export const SteeringMessages: Story = {
  args: {
    entries: [
      question,
      entry('looking', 'assistant', [text('I am looking at the export.')], { minute: 1 }),
      steer('delivered', 'Only touch the CSV path.', 'delivered'),
      steer('failed', 'Leave the JSON export alone.', 'failed'),
      steer('pending', 'Add a test too.', 'pending'),
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Steered message')).toBeInTheDocument();
    await expect(canvas.getByText('Not sent')).toBeVisible();
    await expect(canvas.getByText('Steering…')).toBeVisible();
  },
};

const signal = (id: string, value: string, details: Record<string, unknown>): TimelineEntry =>
  entry(id, 'signal', [text(value)], { minute: 2, content: { metadata: { signal: details } } });

/** A pause of ten minutes or more, and a change of owner, each start the turn that follows them. */
export const Dividers: Story = {
  args: {
    entries: [
      question,
      answer,
      signal('owner', 'Priya Shah took over this session', { type: 'reactive', tagName: SESSION_OWNER_SIGNAL_TAG }),
      entry('later', 'user', [text('Can you do the import side too?')], {
        minute: 122,
        content: { providerMetadata: { mastra: { author: viewer } } },
      }),
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('separator', { name: 'Priya Shah took over this session' })).toBeVisible();
    await expect(canvas.getByRole('separator', { name: /2 hours/ })).toBeVisible();
  },
};

/** What reached the agent besides messages: project instructions, state and other signals. */
export const Signals: Story = {
  args: {
    entries: [
      question,
      signal('instructions', 'Run the tests before you finish.', {
        type: 'reactive',
        tagName: 'system-reminder',
        attributes: { type: 'dynamic-agents-md', path: '/workspace/ledger/AGENTS.md' },
      }),
      signal('state', 'Branch: priya/ledger-export', {
        type: 'state',
        tagName: 'workspace',
        metadata: { state: { id: 'workspace', mode: 'delta' } },
      }),
      signal('phase', 'Phase: Building\nFrom: Planning', { type: 'reactive', tagName: 'factory-phase' }),
      entry('answered', 'assistant', [text(REPLY)], { minute: 3 }),
    ],
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('Project instructions')).toBeVisible();
  },
};

/** What the session tells the person outside any message. */
export const SessionNotice: Story = {
  args: {
    entries: [
      question,
      answer,
      { kind: 'notice', id: 'notice-info', level: 'info', text: 'Session model set to **GPT-5**.' },
      { kind: 'notice', id: 'notice-error', level: 'error', text: 'Could not switch the session model.' },
    ],
  },
};
