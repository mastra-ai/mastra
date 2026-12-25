import type { Meta, StoryObj } from '@storybook/react-vite';
import { useEffect, useState } from 'react';

import { RollingText } from './rolling-text';

const meta: Meta<typeof RollingText> = {
  title: 'Motion/RollingText',
  component: RollingText,
  parameters: { layout: 'centered' },
};

export default meta;
type Story = StoryObj<typeof RollingText>;

const WORDS = ['Reading agent.ts', 'Searching for MessageList', 'Running the tests', 'Done'];

function Rolling({ shimmer }: { shimmer: boolean }) {
  const [index, setIndex] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setIndex(current => (current + 1) % WORDS.length), 1800);
    return () => clearInterval(id);
  }, []);
  return (
    <span className="text-body-sm text-muted-foreground">
      <RollingText shimmer={shimmer}>{WORDS[index]}</RollingText>
    </span>
  );
}

/** New words rise into place while the old ones rise and blur away, and the line glides to its new width. */
export const Default: Story = {
  render: () => <Rolling shimmer={false} />,
};

/** With the shimmer that says the work is still going. */
export const Shimmering: Story = {
  render: () => <Rolling shimmer />,
};
