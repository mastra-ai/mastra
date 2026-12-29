import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, waitFor, within } from 'storybook/test';

import { SectionLoadError } from './card-overview';
import { MovesGraph } from './moves-graph';
import type { MovesGraphPhase } from './moves-graph-model';
import { PhasesPanel } from './phases-panel';
import { TooltipProvider } from '@/ds/components/Tooltip';

const HOUR = 3_600_000;
const now = Date.parse('2026-12-04T14:00:00Z');

const phases: MovesGraphPhase[] = [
  { id: 'intake', name: 'Intake', icon: { name: 'circle-arrow' } },
  { id: 'triage', name: 'Triage', working: true, icon: { name: 'burst', hue: 44 } },
  { id: 'planning', name: 'Planning', working: true, icon: { name: 'progress-quarter', hue: 181 } },
  { id: 'execute', name: 'Building', working: true, icon: { name: 'progress-half', hue: 256 } },
];

/** `[stage, hours ago it was entered, hours ago it was left]`; the last stay is still going. */
const history = (
  [
    ['intake', 27, 18],
    ['triage', 18, 9],
    ['planning', 9, 0.5],
    ['execute', 0.5, undefined],
  ] as const
).map(([stage, from, to]) => ({
  stage,
  enteredAt: new Date(now - from * HOUR).toISOString(),
  exitedAt: to === undefined ? null : new Date(now - to * HOUR).toISOString(),
}));

const meta = {
  title: 'Factory/Session/Phases Panel',
  component: PhasesPanel,
  args: { history, phases, now, children: <MovesGraph history={history} phases={phases} now={now} /> },
  decorators: [
    Story => (
      <TooltipProvider>
        <div className="flex max-h-80 w-104 flex-col">
          <Story />
        </div>
      </TooltipProvider>
    ),
  ],
  argTypes: { children: { control: false }, history: { control: false }, phases: { control: false } },
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component:
          "The phases a card went through, as a card of the session's side panel. It opens on the graph and folds to a row with the time spent in each phase.",
      },
    },
  },
} satisfies Meta<typeof PhasesPanel>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Open: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: /^Phases/ }));
    await waitFor(() => expect(canvas.queryByRole('slider', { name: 'Moves' })).not.toBeInTheDocument());
    await userEvent.click(canvas.getByRole('button', { name: /^Phases/ }));
    await expect(await canvas.findByRole('slider', { name: 'Moves' })).toBeVisible();
  },
};

/** Folded, a bar per phase keeps the shape of the graph. */
export const Folded: Story = { args: { defaultOpen: false } };

/** The host couldn't read the board, so there is no graph to open on. */
export const BoardUnavailable: Story = {
  args: { children: <SectionLoadError>Couldn&apos;t load the board, so phases aren&apos;t shown.</SectionLoadError> },
};
