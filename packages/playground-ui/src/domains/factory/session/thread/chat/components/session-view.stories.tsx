import type { MastraMessagePart } from '@mastra/core/agent-controller';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { FactorySession, factorySessionSpies } from '../../../../../../../.storybook/fixtures/factory-session';
import type { FactorySessionProps } from '../../../../../../../.storybook/fixtures/factory-session';
import { EmptyThreadState } from '../../../empty-thread-state';
import { threadGeometryStyle } from '../../workspace-viewer/layout';
import { OverlaysProvider } from '../overlays';
import type { TimelineEntry } from '../services/transcript';
import { SessionView } from './SessionView';
import { SidebarProvider } from '@/ds/components/Sidebar';

type SessionState = Omit<FactorySessionProps, 'spies' | 'children'>;

const spies = factorySessionSpies();
const retrySession = fn();
const inSession = (session: SessionState) => ({ session });

const START = Date.parse('2026-12-18T09:30:00.000Z');

const message = (minute: number, role: 'user' | 'assistant', ...parts: MastraMessagePart[]): TimelineEntry => {
  const id = `message-${minute}`;
  return {
    kind: 'message',
    id,
    message: { id, role, createdAt: new Date(START + minute * 60_000), content: { format: 2, parts } },
  };
};

const text = (value: string): MastraMessagePart => ({ type: 'text', text: value });

const conversation = [
  message(0, 'user', text('Add a CSV export to the ledger.')),
  message(1, 'assistant', text('The ledger page now has an Export button that downloads the rows as CSV.')),
  message(2, 'user', text('Quote the values too.')),
  message(3, 'assistant', text('Every value is quoted now, so a comma no longer splits a row.')),
  message(4, 'user', text('Cover both with tests.')),
  message(5, 'assistant', text('I added one test for quoted values and one for a long export. Both pass.')),
];

const goal = { objective: 'Every ledger page exports to CSV', iteration: 3, maxRuns: 20, passed: false };

const meta = {
  title: 'Factory/Session/Session View',
  component: SessionView,
  args: { emptyState: <EmptyThreadState /> },
  decorators: [
    (Story, { parameters }) => (
      <SidebarProvider storageKey="story-session-view">
        <OverlaysProvider globalSearch>
          <FactorySession spies={spies} entries={conversation} {...parameters.session}>
            <div className="flex h-screen min-h-0 min-w-0 flex-1 flex-col" style={threadGeometryStyle(0)}>
              <Story />
            </div>
          </FactorySession>
        </OverlaysProvider>
      </SidebarProvider>
    ),
  ],
  argTypes: {
    openingSession: { description: "The session's record is still being created, so placeholders cover the thread." },
    emptyState: { description: 'Shown until the first message.' },
  },
  parameters: {
    layout: 'fullscreen',
    docs: {
      story: { inline: false, height: '620px' },
      description: {
        component:
          "A Factory session's thread: the goal it pursues, the transcript with its rail of turns, the task list and the composer. The page's header and side panel are under Factory/Session/Page Frame.",
      },
    },
  },
} satisfies Meta<typeof SessionView>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Conversation: Story = {
  play: async ({ canvasElement }) => {
    await waitFor(() => expect(within(canvasElement).getByText(/Both pass/)).toBeVisible());
  },
};

/** The starters fill the composer, so the person can change them before sending. */
export const NewThread: Story = {
  parameters: inSession({ entries: [] }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Plan a feature' }));
    await expect(canvas.getByRole('textbox', { name: 'Message' })).toHaveValue('Help me plan a new feature.');
  },
};

export const Working: Story = {
  parameters: inSession({
    phase: 'working',
    entries: [
      ...conversation.slice(0, 5),
      message(5, 'assistant', {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'call-test',
          toolName: 'execute_command',
          args: { command: 'pnpm test csv' },
        },
      }),
    ],
    tasks: [
      { id: 'quote', content: 'Quote the values', activeForm: 'Quoting the values', status: 'completed' },
      { id: 'tests', content: 'Cover both with tests', activeForm: 'Covering both with tests', status: 'in_progress' },
    ],
  }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getByRole('region', { name: 'Current tasks' })).toBeVisible());
    await userEvent.click(canvas.getByRole('button', { name: 'Abort' }));
    await expect(spies.actions.abort).toHaveBeenCalledOnce();
  },
};

/** The agent runs again until a judge says the goal is met. */
export const PursuingGoal: Story = {
  parameters: inSession({
    runtime: { goal: { ...goal, status: 'active', reason: 'The settings page has no export yet' } },
  }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Every ledger page exports to CSV')).toBeInTheDocument();
    await userEvent.click(canvas.getByRole('button', { name: 'Pause' }));
    await expect(spies.actions.goal?.pause).toHaveBeenCalledOnce();
  },
};

export const GoalPaused: Story = {
  parameters: inSession({ runtime: { goal: { ...goal, status: 'paused' } } }),
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Resume' }));
    await expect(spies.actions.goal?.resume).toHaveBeenCalledOnce();
  },
};

export const LoadingMessages: Story = {
  parameters: inSession({ entries: [], loadingHistory: true }),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('region', { name: 'Conversation' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
  },
};

export const MessagesFailed: Story = {
  parameters: inSession({ entries: [], historyError: new Error('The server did not answer') }),
  play: async ({ canvasElement }) => {
    await waitFor(() =>
      expect(within(canvasElement).getByText('Failed to load messages: The server did not answer')).toBeVisible(),
    );
  },
};

/** The session doesn't exist, or belongs to someone who keeps it private. */
export const SessionNotFound: Story = {
  parameters: inSession({
    entries: [],
    session: { sessionError: Object.assign(new Error('Not found'), { status: 404 }), retrySession },
  }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('This session was not found or is private to another user.')).toBeInTheDocument();
    await userEvent.click(canvas.getByRole('button', { name: 'Retry' }));
    await expect(retrySession).toHaveBeenCalledOnce();
  },
};

/** `?` lists the keyboard shortcuts. */
export const KeyboardShortcuts: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.keyboard('?');
    const body = within(canvasElement.ownerDocument.body);
    const dialog = await body.findByRole('dialog', { name: 'Keyboard shortcuts' });
    await expect(within(dialog).getByText('Start a slash command')).toBeInTheDocument();
  },
};
