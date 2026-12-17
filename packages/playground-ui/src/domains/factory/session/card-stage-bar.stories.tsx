import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { CardStageBar } from './card-stage-bar';
import type { CardStagePhase } from './card-stage-bar';

const backlog: CardStagePhase = { id: 'backlog', name: 'Backlog', description: 'Parks it until someone moves it on' };
const planning: CardStagePhase = {
  id: 'planning',
  name: 'Planning',
  description: 'Factory works on it in this session',
  confirmMove: true,
};
const execute: CardStagePhase = {
  id: 'execute',
  name: 'Building',
  description: 'Factory works on it in the Building session',
  confirmMove: true,
};
const done: CardStagePhase = { id: 'done', name: 'Done', description: 'Marks it done', confirmMove: true };
const canceled: CardStagePhase = {
  id: 'canceled',
  name: 'Canceled',
  description: 'Stops all work on this card',
  confirmMove: true,
};

const meta: Meta<typeof CardStageBar> = {
  title: 'Factory/CardStageBar',
  component: CardStageBar,
  parameters: { layout: 'centered' },
  decorators: [
    Story => (
      <div className="@container w-[720px]">
        <Story />
      </div>
    ),
  ],
  args: {
    current: planning,
    track: [backlog, planning, execute, done],
    stop: [canceled],
    previous: backlog,
    next: execute,
    enteredAt: Date.now() - 95 * 60_000,
    onMove: fn(),
  },
};

export default meta;
type Story = StoryObj<typeof CardStageBar>;

/** Moving on to Building starts a run, so it asks first; moving back to Backlog only parks the card. */
export const InWorkingPhase: Story = {};

export const Moving: Story = { args: { moving: true } };

/** A project agent runs Planning, so the pill and the phase's option name it; Factory's default agent goes unnamed. */
export const RunByProjectAgent: Story = {
  args: {
    current: { ...planning, agent: 'Gavin' },
    track: [backlog, { ...planning, agent: 'Gavin' }, execute, done],
  },
};
