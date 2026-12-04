import type { Meta, StoryObj } from '@storybook/react-vite';
import { useEffect, useState } from 'react';

import { ProgressStatus } from './progress-status';

const meta: Meta<typeof ProgressStatus> = {
  title: 'Elements/ProgressStatus',
  component: ProgressStatus,
  parameters: { layout: 'centered' },
  args: {
    messages: ['Creating storage buckets…', 'Mounting the file system…', 'Almost ready…'],
    intervalMs: 2500,
  },
};

export default meta;
type Story = StoryObj<typeof ProgressStatus>;

/** Steps one after another, staying on the last. On a setup screen, `EmptyState`'s `progress` shows this line. */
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

/** One step at a time from real progress: the words roll whenever they change. */
export const DrivenBySteps: Story = {
  render: () => <DrivenByRealSteps />,
};

/** A step wider than its line fades at the edge instead of wrapping onto a second line. */
export const LongStep: Story = {
  args: { messages: 'Attaching the storage buckets to each environment in this project…' },
  decorators: [Story => <div className="w-60">{Story()}</div>],
};
