import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import type { TimelineEntry } from '../../services/transcript';
import { ActivityLine } from './activity-line';
import { RunLine } from './run-line';
import { Button } from '@/ds/components/Button';

const meta = {
  title: 'AI/Transcript/Activity Line',
  component: RunLine,
  args: { state: 'thinking', live: true, onSettled: fn() },
  argTypes: {
    state: { description: 'What the agent is doing, or the tool call it is on.' },
    live: { description: 'The run is going or waits on the person. When it ends, the line fades out.' },
  },
  decorators: [
    Story => (
      <div className="w-full max-w-3xl p-4">
        <Story />
      </div>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          "The last row of a working turn in a Factory session. `ActivityLine` reads the state from the transcript, and steps aside while the reply is being written or while the turn's own line of work already says it.",
      },
    },
  },
} satisfies Meta<typeof RunLine>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Thinking: Story = {};

/** The words come from the tool call itself. */
export const RunningTool: Story = {
  args: { state: { toolName: 'execute_command', args: { command: 'pnpm test csv' } } },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText(/pnpm test csv/)).toBeInTheDocument();
  },
};

/** The run waits while the agent's memory catches up. */
export const UpdatingMemory: Story = { args: { state: 'memory' } };

/** The agent asked for an approval or an answer, so the line holds until it gets one. */
export const WaitingForYou: Story = { args: { state: 'waiting' } };

const entries: TimelineEntry[] = [
  {
    kind: 'message',
    id: 'question',
    message: {
      id: 'question',
      role: 'user',
      createdAt: new Date('2026-12-15T09:30:00.000Z'),
      content: { format: 2, parts: [{ type: 'text', text: 'Run the tests.' }] },
    },
  },
];

/** The line says Done for a beat when the run ends, fades out, and comes back with the next run. */
export const RunEndsAndStartsAgain: Story = {
  render: function Runs() {
    const [run, setRun] = useState({ busy: true, started: 1 });
    return (
      <div className="flex flex-col items-start gap-4">
        <Button onClick={() => setRun(({ busy, started }) => ({ busy: !busy, started: busy ? started : started + 1 }))}>
          {run.busy ? 'End the run' : 'Start a run'}
        </Button>
        <ActivityLine entries={entries} busy={run.busy} runsStarted={run.started} stretchLive={false} />
      </div>
    );
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Thinking')).toBeInTheDocument();
    await userEvent.click(canvas.getByRole('button', { name: 'End the run' }));
    await expect(canvas.getByText('Done')).toBeInTheDocument();
    await waitFor(() => expect(canvas.queryByText('Done')).not.toBeInTheDocument(), { timeout: 5000 });
    await userEvent.click(canvas.getByRole('button', { name: 'Start a run' }));
    await expect(canvas.getByText('Thinking')).toBeInTheDocument();
  },
};
