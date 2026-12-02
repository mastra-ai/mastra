import type { Meta, StoryObj } from '@storybook/react-vite';
import { useEffect, useState } from 'react';

import { Button } from '../Button';
import { EmptyState } from '../EmptyState';
import { EmptyStateArt } from '../EmptyStateArt';
import { ProgressStatus } from './progress-status';

const meta: Meta<typeof ProgressStatus> = {
  title: 'Elements/ProgressStatus',
  component: ProgressStatus,
  parameters: { layout: 'centered' },
  args: {
    messages: ['Setting up…', 'Creating storage…', 'Almost ready…'],
    intervalMs: 2500,
    active: true,
  },
};

export default meta;
type Story = StoryObj<typeof ProgressStatus>;

/** Steps one after another, staying on the last: for a setup whose stages are known but not reported. */
export const Steps: Story = {};

const DEPLOY_STEPS = ['Queued…', 'Building…', 'Deploying…'];

function DrivenByRealSteps() {
  const [step, setStep] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setStep(current => (current + 1) % DEPLOY_STEPS.length), 1800);
    return () => clearInterval(id);
  }, []);
  return <ProgressStatus messages={DEPLOY_STEPS[step] ?? []} />;
}

/** One message at a time from real progress: the words roll whenever they change. */
export const DrivenBySteps: Story = {
  render: () => <DrivenByRealSteps />,
};

/** Without the shimmer. */
export const Still: Story = {
  args: { active: false },
};

/** On a setup screen, in place of the busy button, next to the docs link people read while they wait. */
export const InEmptyState: Story = {
  parameters: { layout: 'fullscreen' },
  decorators: [Story => <div className="grid h-screen place-items-center">{Story()}</div>],
  render: args => (
    <EmptyState
      variant="fill"
      layout="split"
      iconSlot={<EmptyStateArt name="workspaces" state="working" />}
      titleSlot="Setting up workspaces"
      descriptionSlot="Persistent file storage your agents, tools and workflows read and write."
      actionSlot={
        <div className="flex items-center gap-3">
          <ProgressStatus {...args} />
          <Button>Docs</Button>
        </div>
      }
    />
  ),
};
