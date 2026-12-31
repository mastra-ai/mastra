import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, within } from 'storybook/test';

import { TracesDataListNameCell } from './traces-data-list-cells';

const NAME = 'Code Agent › tool: search_docs › skill: summarize the retrieved pages';

const meta: Meta<typeof TracesDataListNameCell> = {
  title: 'Design System/DataDisplay/TracesDataList/NameCell',
  component: TracesDataListNameCell,
  args: { name: NAME, parentSpanId: 'parent' },
  decorators: [
    Story => (
      <div className="w-40">
        <Story />
      </div>
    ),
  ],
};

export default meta;
type Story = StoryObj<typeof meta>;

/** The rendered line count of the name: its height over its line height. */
function renderedLines(canvasElement: HTMLElement) {
  const name = within(canvasElement).getByText(NAME);
  const lineHeight = parseFloat(getComputedStyle(name).lineHeight);
  return Math.round(name.getBoundingClientRect().height / lineHeight);
}

/** A long name in a narrow column is cut off on one line. */
export const Truncated: Story = {
  play: async ({ canvasElement }) => {
    await expect(renderedLines(canvasElement)).toBe(1);
  },
};

/** With `wrap`, the same name shows on two lines, the rest cut off at the end of the second. */
export const Wrapped: Story = {
  args: { wrap: true },
  play: async ({ canvasElement }) => {
    await expect(renderedLines(canvasElement)).toBe(2);
  },
};
