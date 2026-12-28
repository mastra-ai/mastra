import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { CardStageBar, CardStageSummary } from './card-stage-bar';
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
  title: 'Factory/Session/Card Stage Bar',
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
    agent: 'Code agent',
    onMove: fn(),
  },
};

export default meta;
type Story = StoryObj<typeof CardStageBar>;

/** Moving on to Building starts a run, so it asks first; moving back to Backlog only parks the card. */
export const InWorkingPhase: Story = {};

/** The phase names one of the project's agents, which hangs in the tab under the pill. */
export const WithProjectAgent: Story = { args: { agent: 'Gavin' } };

/** A card waiting in a phase has no agent at work, so no tab. */
export const InRestingPhase: Story = {
  args: { current: backlog, previous: undefined, next: planning, agent: undefined },
};

/** The card is on its way to another phase. */
export const Moving: Story = { args: { moving: true } };

/** The stage can't be moved from here: the header names it and says why. */
export const CannotMove: Story = {
  render: () => <CardStageSummary phase={planning} note="Couldn't load the board" />,
};
