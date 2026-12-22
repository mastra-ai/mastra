import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';

import { FactorySession, factorySessionSpies } from '../../../../../../../../.storybook/fixtures/factory-session';
import type { FactorySessionProps } from '../../../../../../../../.storybook/fixtures/factory-session';
import type { GoalSnapshot } from '../../services/runtime';
import { ConnectionActivity } from './ConnectionActivity';
import { GoalStatus } from './GoalStatus';
import { OperationalMemoryStatus } from './OperationalMemoryStatus';
import { QueuedFollowUps } from './QueuedFollowUps';
import { RuntimeActivity } from './RuntimeActivity';
import { StatusLine } from './StatusLine';

type SessionState = Omit<FactorySessionProps, 'spies' | 'children'>;

const spies = factorySessionSpies();

/** Both budgets part full, as a session reads them a few turns in. */
const budgets = { pendingTokens: 12_400, threshold: 30_000, observationTokens: 18_000, reflectionThreshold: 40_000 };

const goal: GoalSnapshot = {
  objective: 'Ship the ledger export with tests passing',
  status: 'active',
  iteration: 2,
  maxRuns: 10,
  passed: false,
};

function inSession(session: SessionState) {
  return { session };
}

const meta = {
  title: 'Factory/Session/Status Line',
  component: StatusLine,
  subcomponents: { ConnectionActivity, GoalStatus, QueuedFollowUps, RuntimeActivity, OperationalMemoryStatus },
  parameters: { layout: 'padded', ...inSession({}) },
  decorators: [
    (Story, { parameters }) => (
      <FactorySession spies={spies} {...parameters.session}>
        <div className="mx-auto w-full max-w-3xl">
          <Story />
        </div>
      </FactorySession>
    ),
  ],
} satisfies Meta<typeof StatusLine>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Connected and idle on a new session: nothing to report until memory starts filling. */
export const Idle: Story = {
  play: async ({ canvasElement }) => {
    const statusLine = within(canvasElement).getByLabelText('Session status line');
    await expect(statusLine.textContent).toBe('');
  },
};

/** The spinning composer ring shows the run; the line only announces it, and reads the decode speed. */
export const Working: Story = {
  parameters: inSession({ phase: 'working', runtime: { tokensPerSec: 48, omProgress: budgets } }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const working = canvas.getByRole('status');
    await expect(working).toHaveTextContent('Working…');
    await expect(working).toHaveClass('sr-only');
    await expect(canvas.getByText('48 tok/s')).toBeVisible();
  },
};

/** A thread page whose session is still connecting: sends queue behind it. */
export const ConnectingThread: Story = {
  parameters: inSession({ connection: 'connecting' }),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('status')).toHaveTextContent('Connecting…');
  },
};

/** A session whose workspace was never materialized reads as setting up rather than connecting. */
export const PreparingWorkspace: Story = {
  parameters: inSession({ connection: 'connecting', session: { workspacePending: true } }),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('status')).toHaveTextContent('Preparing workspace…');
  },
};

/** The notice above the composer owns a dropped connection, so the line goes quiet until it recovers. */
export const Reconnecting: Story = {
  parameters: inSession({ connection: 'reconnecting', phase: 'working', runtime: { tokensPerSec: 48 } }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByRole('status')).not.toBeInTheDocument();
    await expect(canvas.getByText('48 tok/s')).toBeVisible();
  },
};

/** `/goal` keeps the agent running until a judge passes the objective. */
export const PursuingGoal: Story = {
  parameters: inSession({ phase: 'working', runtime: { goal, tokensPerSec: 31 } }),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('pursuing goal')).toBeVisible();
  },
};

/** A goal parks when its judge fails or it runs out of evaluations. */
export const GoalPaused: Story = {
  parameters: inSession({ runtime: { goal: { ...goal, status: 'paused', reason: 'Out of evaluations' } } }),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('goal paused')).toBeVisible();
  },
};

/** `/follow-up` messages wait for the current run to end. */
export const QueuedFollowUpMessages: Story = {
  parameters: inSession({ phase: 'working', runtime: { followUpCount: 2, tokensPerSec: 52 } }),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('2 queued')).toBeVisible();
  },
};

/** Both memory budgets, idle: the message window fills toward an observation, observations toward a reflection. */
export const MemoryBudgets: Story = {
  parameters: inSession({ runtime: { omProgress: budgets } }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const trigger = canvas.getByRole('button', {
      name: 'Memory budgets: Message window until next observation, 12.4 of 30k. Observations accumulated until next reflection, 18 of 40k',
    });
    await userEvent.click(trigger);
    const details = within(canvasElement.ownerDocument.body);
    await expect(await details.findByText('Read into memory once full')).toBeVisible();
    await expect(details.getByText('Consolidated into a reflection once full')).toBeVisible();
  },
};

/** Before the first observation only the message window has anything to show. */
export const MessageWindowOnly: Story = {
  parameters: inSession({ runtime: { omProgress: { ...budgets, observationTokens: 0 } } }),
  play: async ({ canvasElement }) => {
    const meters = within(canvasElement).getAllByRole('meter');
    await expect(meters).toHaveLength(1);
    await expect(meters[0]).toHaveAccessibleName('Message window until next observation');
  },
};

/** A full message window holds the run while it is saved to memory. */
export const SavingMemory: Story = {
  parameters: inSession({
    phase: 'working',
    runtime: { omPhase: 'observing', omProgress: { ...budgets, pendingTokens: 30_000 } },
  }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('saving memory')).toBeVisible();
    await expect(canvas.getByRole('meter', { name: 'Saving the message window to memory' })).toBeInTheDocument();
  },
};

/** Full observations hold the run while they are consolidated into a reflection. */
export const ConsolidatingMemory: Story = {
  parameters: inSession({
    phase: 'working',
    runtime: { omPhase: 'reflecting', omProgress: { ...budgets, observationTokens: 40_000 } },
  }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('consolidating memory')).toBeVisible();
    await expect(canvas.getByRole('meter', { name: 'Consolidating observations' })).toBeInTheDocument();
  },
};

/** Saving ahead of the threshold doesn't hold the run, so nothing shimmers. */
export const SavingInBackground: Story = {
  parameters: inSession({
    phase: 'working',
    runtime: { bufferingMessages: true, omProgress: { ...budgets, pendingTokens: 24_000 }, tokensPerSec: 44 },
  }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByText('saving memory')).not.toBeInTheDocument();
    await expect(
      canvas.getByRole('meter', { name: 'Saving the message window to memory in the background' }),
    ).toBeInTheDocument();
  },
};
