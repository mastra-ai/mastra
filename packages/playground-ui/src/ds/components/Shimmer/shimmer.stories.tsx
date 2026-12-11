import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';

import { Button } from '../Button';
import { Txt } from '../Txt';
import { Shimmer } from './shimmer';

const meta: Meta<typeof Shimmer> = {
  title: 'Design System/Motion/Shimmer',
  component: Shimmer,
  parameters: { layout: 'centered' },
  args: {
    active: true,
    children: 'Drafting a response from the available context',
  },
};

export default meta;
type Story = StoryObj<typeof Shimmer>;

export const Default: Story = {};

function StreamingPreview() {
  const [active, setActive] = useState(true);

  return (
    <div className="flex w-120 flex-col items-start gap-4">
      {/* The sweep runs in the ink of the text around it: the type and colour come from the Txt it sits in. */}
      <Txt as="p" variant="body" tone="ink">
        <Shimmer active={active}>The assistant keeps the same text node while streaming settles.</Shimmer>
      </Txt>
      <Button onClick={() => setActive(current => !current)}>{active ? 'Finish streaming' : 'Resume streaming'}</Button>
    </div>
  );
}

export const ActiveToSettled: Story = {
  render: () => <StreamingPreview />,
};
