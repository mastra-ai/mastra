import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import { TaskList, TaskListContainer, TaskListProgress, TaskListRow, TaskListStatusIcon } from './task-list';
import type { TaskListItem } from './task-list';

const inspected: TaskListItem = {
  id: 'inspect',
  content: 'Inspect the ledger tables',
  status: 'completed',
  activeForm: 'Inspecting the ledger tables',
};
const exporting: TaskListItem = {
  id: 'export',
  content: 'Add the CSV export',
  status: 'in_progress',
  activeForm: 'Adding the CSV export',
};
const testing: TaskListItem = {
  id: 'test',
  content: 'Cover it with tests',
  status: 'pending',
  activeForm: 'Covering it with tests',
};
const tasks = [inspected, exporting, testing];

const meta = {
  title: 'AI/Task List/Parts',
  component: TaskList,
  subcomponents: { TaskListContainer, TaskListProgress, TaskListRow, TaskListStatusIcon },
  args: { tasks },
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
          'The pieces `TaskList` is made of, and how they behave docked above the composer. Studio and Factory both render `<TaskList tasks={tasks} />` and leave the rest to it.',
      },
    },
  },
} satisfies Meta<typeof TaskList>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A ring per status, each named for screen readers. */
export const StatusIcons: Story = {
  render: () => (
    <div className="flex items-center gap-4">
      <TaskListStatusIcon status="pending" />
      <TaskListStatusIcon status="in_progress" />
      <TaskListStatusIcon status="completed" />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const icons = within(canvasElement).getAllByRole('img');
    await expect(icons.map(icon => icon.getAttribute('aria-label'))).toEqual(['Pending', 'In progress', 'Completed']);
  },
};

/** Done is struck through, the active task says what is happening now, and what comes next stays quiet. */
export const Rows: Story = {
  render: () => (
    <TaskListContainer aria-label="Task list">
      <ul className="p-3">
        {tasks.map(task => (
          <TaskListRow key={task.id} task={task} />
        ))}
      </ul>
    </TaskListContainer>
  ),
  play: async ({ canvasElement }) => {
    const [done, active, next] = within(canvasElement).getAllByRole('listitem');
    await expect(done).toContainElement(within(canvasElement).getByRole('img', { name: 'Completed' }));
    await expect(active).toContainElement(within(canvasElement).getByText('Adding the CSV export'));
    await expect(within(canvasElement).getByText('Add the CSV export').parentElement).toHaveAttribute(
      'aria-hidden',
      'true',
    );
    await expect(next).toContainElement(within(canvasElement).getByText('Cover it with tests'));
  },
};

/** One bar per task. The count is in the tooltip. */
export const Progress: Story = {
  render: () => <TaskListProgress tasks={tasks} className="ml-0" />,
  play: async ({ canvasElement }) => {
    const progress = within(canvasElement).getByRole('progressbar', { name: 'Task completion' });
    await expect(progress).toHaveAttribute('aria-valuenow', '1');
    await expect(progress).toHaveAttribute('aria-valuemax', '3');
    // On a fresh page the tooltip starts listening just after the first paint, so hover until it opens.
    await waitFor(async () => {
      await userEvent.unhover(progress);
      await userEvent.hover(progress);
      await expect(within(canvasElement.ownerDocument.body).getByRole('tooltip')).toHaveTextContent('1/3 completed');
    });
  },
};

/** Collapsed, the card keeps the active task and trades the other rows for the progress bars; clicking it opens the list again. */
export const CollapseAndExpand: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByRole('progressbar')).not.toBeInTheDocument();
    await expect(canvas.getAllByRole('listitem')).toHaveLength(3);

    await userEvent.click(canvas.getByRole('button', { name: 'Collapse tasks' }));
    await expect(await canvas.findByRole('progressbar', { name: 'Task completion' })).toBeInTheDocument();
    await expect(canvas.getAllByRole('listitem')).toHaveLength(1);
    await waitFor(() => expect(canvas.getByText('Adding the CSV export')).toBeVisible());

    await userEvent.click(canvas.getByTestId('task-list'));
    await expect(canvas.getByRole('button', { name: 'Collapse tasks' })).toHaveAttribute('aria-expanded', 'true');
    await expect(canvas.getAllByRole('listitem')).toHaveLength(3);
  },
};

/** Once every task is done the list leaves the composer. */
export const HidesWhenComplete: Story = {
  args: { tasks: tasks.map(task => ({ ...task, status: 'completed' })) },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).queryByTestId('task-list')).not.toBeInTheDocument();
  },
};
