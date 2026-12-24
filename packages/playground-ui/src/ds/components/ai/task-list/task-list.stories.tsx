import type { Meta, StoryObj } from '@storybook/react-vite';
import { useEffect, useState } from 'react';
import { expect, userEvent, within } from 'storybook/test';
import { TaskList } from './task-list';
import type { TaskListItem } from './task-list';

const meta: Meta<typeof TaskList> = {
  title: 'AI/Task List',
  component: TaskList,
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
          'What the agent plans to do and where it is, above the composer. Finished tasks are struck through, and the current one is worded as it happens.',
      },
    },
  },
};

export default meta;
type Story = StoryObj<typeof TaskList>;

export const MixedProgress: Story = {
  args: {
    tasks: [
      {
        id: 'inspect',
        content: 'Inspect existing components',
        status: 'completed',
        activeForm: 'Inspecting existing components',
      },
      { id: 'tests', content: 'Add component tests', status: 'in_progress', activeForm: 'Adding component tests' },
      { id: 'build', content: 'Build the package', status: 'pending', activeForm: 'Building the package' },
    ],
  },
};

/** Folded, it keeps only the current task. */
export const Collapsed: Story = {
  args: MixedProgress.args,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Collapse tasks' }));
    await expect(canvas.getByRole('button', { name: 'Show all tasks' })).toBeInTheDocument();
  },
};

export const OneActiveTask: Story = {
  args: {
    tasks: [
      {
        id: 'implement',
        content: 'Implement the shared primitive',
        status: 'in_progress',
        activeForm: 'Implementing the shared primitive',
      },
    ],
  },
};

/** A long list scrolls to the current task instead of growing. */
export const LongList: Story = {
  args: {
    tasks: [
      { id: 'signal', content: 'Collect existing review signal', status: 'completed', activeForm: 'Collecting signal' },
      {
        id: 'gate',
        content: 'Run quality gate in the sandbox',
        status: 'completed',
        activeForm: 'Running quality gate',
      },
      { id: 'history', content: 'Trace history and architecture', status: 'completed', activeForm: 'Tracing history' },
      {
        id: 'verdict',
        content: 'Form a verdict with an adversarial check',
        status: 'in_progress',
        activeForm: 'Forming a verdict with an adversarial check',
      },
      {
        id: 'publish',
        content: 'Publish the review on the pull request',
        status: 'pending',
        activeForm: 'Publishing the review',
      },
      {
        id: 'handoff',
        content: 'Request the stage transition and post the handoff',
        status: 'pending',
        activeForm: 'Posting the handoff',
      },
    ],
  },
};

const statusAtStep = (index: number, step: number): TaskListItem['status'] => {
  if (index < step) return 'completed';
  if (index === step) return 'in_progress';
  return 'pending';
};

/** The current task moves on by itself every couple of seconds. */
export const Live: Story = {
  render: function LiveStory() {
    const tasks = LongList.args?.tasks ?? [];
    const [step, setStep] = useState(0);
    useEffect(() => {
      const interval = setInterval(() => setStep(current => (current + 1) % tasks.length), 1800);
      return () => clearInterval(interval);
    }, [tasks.length]);
    return <TaskList tasks={tasks.map((task, index) => ({ ...task, status: statusAtStep(index, step) }))} />;
  },
};
