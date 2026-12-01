import type { Meta, StoryObj } from '@storybook/react-vite';
import { useEffect, useState } from 'react';

import { Button } from '../Button';
import { EmptyState } from '../EmptyState';
import { EmptyStateArt } from '../EmptyStateArt';
import { Spinner } from '../Spinner';
import { Txt } from '../Txt';
import { ProgressStatus } from './progress-status';

const meta: Meta<typeof ProgressStatus> = {
  title: 'Elements/ProgressStatus',
  component: ProgressStatus,
  parameters: { layout: 'centered' },
  args: {
    messages: ['Creating a database…', 'Applying migrations…', 'Connecting your project…', 'Almost there…'],
    intervalMs: 2500,
    order: 'sequence',
    active: true,
  },
  decorators: [
    Story => (
      <Txt as="span" variant="body-sm" tone="muted">
        <Story />
      </Txt>
    ),
  ],
};

export default meta;
type Story = StoryObj<typeof ProgressStatus>;

/** Steps one after another, holding on the last: for a wait whose stages are known but not reported. */
export const Sequence: Story = {};

/** Goes through the messages in order and starts over: for a wait that repeats the same stages, such as a deploy. */
export const Loop: Story = {
  args: { order: 'loop' },
};

/** Picks another message at random every interval: for a wait with no real stages, such as an experiment run. */
export const Shuffle: Story = {
  args: {
    order: 'shuffle',
    messages: ['Calling your target…', 'Consulting the scorers…', 'Grading the answers…', 'Tallying the results…'],
  },
};

const DEPLOY_STEPS = ['Queued…', 'Installing dependencies…', 'Building…', 'Deploying…'];

function DrivenByRealSteps() {
  const [step, setStep] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setStep(current => (current + 1) % DEPLOY_STEPS.length), 1800);
    return () => clearInterval(id);
  }, []);
  return <ProgressStatus messages={DEPLOY_STEPS[step] ?? []} />;
}

/** One message at a time from real progress: the text rolls whenever it changes. */
export const DrivenBySteps: Story = {
  render: () => <DrivenByRealSteps />,
};

/** Inside a status line, a card row or a description, where it takes the surrounding typography. */
export const Inline: Story = {
  args: { appearance: 'inline' },
};

/** Without its spinner, for a place that already shows one. */
export const WithoutIcon: Story = {
  args: { icon: false },
};

function Settling() {
  const [active, setActive] = useState(true);
  return (
    <div className="flex flex-col items-start gap-4">
      <ProgressStatus
        messages={active ? 'Saving memory…' : 'Memory saved'}
        active={active}
        icon={active ? undefined : false}
      />
      <Button onClick={() => setActive(current => !current)}>{active ? 'Finish' : 'Start again'}</Button>
    </div>
  );
}

/** The shimmer settles when the work ends, and the words roll to the outcome. */
export const ActiveToSettled: Story = {
  render: () => <Settling />,
};

/** A long setup in place of a disabled busy button: the same size, and it says what is going on. */
export const InEmptyState: Story = {
  parameters: { layout: 'fullscreen' },
  decorators: [Story => <div className="grid h-screen place-items-center">{Story()}</div>],
  render: args => (
    <EmptyState
      variant="fill"
      layout="split"
      iconSlot={<EmptyStateArt name="databases" state="working" />}
      titleSlot="Setting up Managed Agents"
      descriptionSlot="Creating a database for this project’s agents and datasets. Usually under a minute. You can leave this page."
      actionSlot={<ProgressStatus {...args} />}
    />
  ),
};

/** Under a page-level spinner, as the experiment run screen shows it. */
export const UnderSpinner: Story = {
  render: () => (
    <EmptyState
      iconSlot={<Spinner />}
      titleSlot="Experiment in progress"
      descriptionSlot={
        <ProgressStatus
          appearance="inline"
          icon={false}
          order="shuffle"
          intervalMs={2000}
          messages={['Calling your target…', 'Consulting the scorers…', 'Grading the answers…']}
        />
      }
    />
  ),
};
