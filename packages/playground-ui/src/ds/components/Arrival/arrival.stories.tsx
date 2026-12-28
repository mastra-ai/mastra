import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { expect, userEvent, within } from 'storybook/test';

import { Button } from '../Button';
import { Card, CardContent } from '../Card';
import { Txt } from '../Txt';
import { ArrivalScope, Arriving, Continuing, Unwatched } from './arrival';
import { ARRIVING_CLASS } from '@/ds/tokens';

const meta: Meta<typeof ArrivalScope> = {
  title: 'Design System/Motion/Arrival',
  component: ArrivalScope,
  parameters: {
    layout: 'centered',
    // The stories lay out their own examples, so there are no props to change here.
    controls: { disable: true },
  },
};

export default meta;
type Story = StoryObj<typeof ArrivalScope>;

function ArrivalDemo() {
  const [items, setItems] = useState(['Restored conversation', 'Existing tool result']);

  return (
    <div className="flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-4">
      <ArrivalScope>
        <div className="flex flex-col gap-2">
          {items.map(item => (
            // Arriving only plays the entrance: what lands brings its own surface, as a tool card or a message does.
            <Arriving key={item}>
              <Card>
                <CardContent>
                  <Txt variant="caption" tone="ink">
                    {item}
                  </Txt>
                </CardContent>
              </Card>
            </Arriving>
          ))}
        </div>
      </ArrivalScope>
      <Button
        onClick={() => setItems(current => [...current, `New streamed item ${current.length - 1}`])}
        disabled={items.length >= 5}
      >
        Add streamed item
      </Button>
    </div>
  );
}

/** What was already there stays still, and what is added fades in. */
export const ExistingAndNewContent: Story = {
  render: () => <ArrivalDemo />,
};

function RunLine({ children }: { children: string }) {
  return (
    <Txt variant="body-sm" tone="ink">
      {children}
    </Txt>
  );
}

function ContinuingDemo() {
  const [reading, setReading] = useState(false);
  return (
    <div className="flex w-72 flex-col items-start gap-4">
      <ArrivalScope>
        {reading ? (
          <Arriving key="reading">
            <Continuing>
              <RunLine>Reading ledger.ts</RunLine>
            </Continuing>
          </Arriving>
        ) : (
          <RunLine>Thinking</RunLine>
        )}
      </ArrivalScope>
      <Button disabled={reading} onClick={() => setReading(true)}>
        Start reading
      </Button>
    </div>
  );
}

const entrancesOf = (element: Element | null) =>
  (element?.getAnimations() ?? []).filter(
    animation => 'animationName' in animation && animation.animationName === ARRIVING_CLASS,
  );

/** The run's indicator steps onto the line that names what it does, so that line shows at once instead of fading in. */
export const ContinuingContent: Story = {
  render: () => <ContinuingDemo />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Start reading' }));
    const arriving = canvas.getByText('Reading ledger.ts').closest(`.${ARRIVING_CLASS}`);
    await expect(arriving).not.toBeNull();
    await expect(entrancesOf(arriving)).toHaveLength(0);
  },
};

function UnwatchedDemo() {
  const [files, setFiles] = useState(1);
  const label = `Read ${files} ${files === 1 ? 'file' : 'files'}`;
  return (
    <div className="flex w-72 flex-col items-start gap-4">
      <ArrivalScope>
        <Unwatched>
          <Arriving key={label}>
            <RunLine>{label}</RunLine>
          </Arriving>
        </Unwatched>
      </ArrivalScope>
      <Button disabled={files >= 5} onClick={() => setFiles(files + 1)}>
        Read another file
      </Button>
    </div>
  );
}

/** An activity line rolls its own words when they change, so nothing inside it fades in as well. */
export const UnwatchedContent: Story = {
  render: () => <UnwatchedDemo />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Read another file' }));
    await expect(canvas.getByText('Read 2 files').closest(`.${ARRIVING_CLASS}`)).toBeNull();
  },
};
