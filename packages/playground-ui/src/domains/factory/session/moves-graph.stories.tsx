import type { Meta, StoryObj } from '@storybook/react-vite';
import { MovesGraph } from './moves-graph';
import type { MovesGraphEntry, MovesGraphPhase } from './moves-graph-model';

const MINUTE = 60_000;
const now = Date.parse('2026-12-04T14:00:00Z');

/** The Work board's phases; built-in boards leave `kind` unset so each stage keeps its own art and colour. */
const phases: MovesGraphPhase[] = [
  { id: 'intake', name: 'Intake' },
  { id: 'triage', name: 'Triage', working: true },
  { id: 'planning', name: 'Planning', working: true },
  { id: 'execute', name: 'Execute', working: true },
  { id: 'review', name: 'Review', working: true },
  { id: 'done', name: 'Done', terminal: true },
  { id: 'canceled', name: 'Canceled', terminal: true },
];

/** Stays as `[stage, minutes]`, back to back, the last one ending `endsAgo` minutes before now. */
function history(stays: [string, number][], { live = false, endsAgo = 0 } = {}): MovesGraphEntry[] {
  const total = stays.reduce((sum, [, minutes]) => sum + minutes, 0);
  let at = now - (total + endsAgo) * MINUTE;
  return stays.map(([stage, minutes], index) => {
    const enteredAt = new Date(at).toISOString();
    at += minutes * MINUTE;
    const last = index === stays.length - 1;
    return { stage, enteredAt, exitedAt: last && (live || minutes === 0) ? null : new Date(at).toISOString() };
  });
}

const meta: Meta<typeof MovesGraph> = {
  title: 'Factory/Session/Moves Graph',
  component: MovesGraph,
  parameters: { layout: 'centered' },
  decorators: [
    Story => (
      <div className="w-[380px] rounded-lg border border-border bg-surface-panel py-3">
        <Story />
      </div>
    ),
  ],
  args: { phases, now },
};

export default meta;
type Story = StoryObj<typeof MovesGraph>;

export const Finished: Story = {
  args: {
    history: history([
      ['intake', 3],
      ['triage', 11],
      ['planning', 64],
      ['execute', 98],
      ['review', 15],
      ['execute', 23],
      ['review', 54],
      ['done', 0],
    ]),
  },
};

export const AgentRunning: Story = {
  args: {
    history: history(
      [
        ['intake', 4],
        ['triage', 9],
        ['planning', 22],
        ['execute', 45],
      ],
      { live: true },
    ),
  },
};

export const SentBackMany: Story = {
  args: {
    history: history(
      [
        ['intake', 2],
        ['planning', 18],
        ['execute', 30],
        ['review', 8],
        ['execute', 12],
        ['review', 6],
        ['execute', 9],
        ['review', 7],
        ['planning', 10],
        ['execute', 25],
        ['review', 12],
      ],
      { live: true },
    ),
  },
};

export const LongTimeParked: Story = {
  args: {
    history: history([
      ['intake', 11 * 24 * 60 + 300],
      ['triage', 12],
      ['planning', 30],
      ['execute', 70],
      ['review', 20],
      ['done', 0],
    ]),
  },
};

export const RemovedStageCanceled: Story = {
  args: {
    history: history([
      ['intake', 20],
      ['execute', 40],
      ['qa-old', 35],
      ['execute', 15],
      ['canceled', 0],
    ]),
  },
};

export const EveryMoveInOneMinute: Story = {
  args: {
    history: [
      {
        stage: 'intake',
        enteredAt: new Date(now - 30_000).toISOString(),
        exitedAt: new Date(now - 20_000).toISOString(),
      },
      {
        stage: 'triage',
        enteredAt: new Date(now - 20_000).toISOString(),
        exitedAt: new Date(now - 10_000).toISOString(),
      },
      { stage: 'canceled', enteredAt: new Date(now - 10_000).toISOString() },
    ],
  },
};

/** A stay too short to see beside a long one: its bar keeps a minimum width, and the next stay starts after it. */
export const QuickFirstMove: Story = {
  args: {
    history: history([
      ['intake', 0.3],
      ['review', 300],
      ['done', 0],
    ]),
  },
};

/** The card has only just moved: the stay it left ends where the new one's bar starts. */
export const JustMoved: Story = {
  args: {
    history: history(
      [
        ['intake', 5],
        ['planning', 40],
        ['execute', 0.2],
      ],
      { live: true },
    ),
  },
};

/**
 * Dozens of one-minute moves between two long stays: the quick stays keep a minimum width and the long
 * ones still take their share of the time, so the axis, the bars and the time under the pointer agree.
 */
export const ManyQuickMoves: Story = {
  args: {
    history: history([
      ['planning', 140],
      ...Array.from({ length: 80 }, (_, index): [string, number] => [index % 2 ? 'review' : 'execute', 1]),
      ['review', 100],
      ['done', 0],
    ]),
  },
};
