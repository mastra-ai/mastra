import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { fn } from 'storybook/test';

import { ThinkingLevelRamp } from './thinking-level-ramp';
import { ALL_LEVELS, LOW_HIGH_LEVELS } from './thinking-level-story-data';
import type { Level } from './thinking-level-story-data';

const meta: Meta<typeof ThinkingLevelRamp> = {
  title: 'Design System/Elements/ThinkingLevel/Ramp',
  component: ThinkingLevelRamp,
  parameters: {
    layout: 'centered',
  },
  decorators: [
    Story => (
      <div className="w-72">
        <Story />
      </div>
    ),
  ],
};

export default meta;
type Story = StoryObj<typeof ThinkingLevelRamp>;

function ControlledRamp({ initial = 'medium', slowSave }: { initial?: Level; slowSave?: boolean }) {
  const [value, setValue] = useState<Level>(initial);
  const change = async (next: Level) => {
    if (slowSave) {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 1500);
      await promise;
    }
    setValue(next);
  };
  return <ThinkingLevelRamp options={ALL_LEVELS} value={value} label="Thinking" onChange={change} />;
}

export const Default: Story = {
  render: () => <ControlledRamp />,
};

export const FewerLevels: Story = {
  render: function Render() {
    const [value, setValue] = useState<Level>('high');
    return <ThinkingLevelRamp options={LOW_HIGH_LEVELS} value={value} label="Thinking" onChange={setValue} />;
  },
};

/** A level set for this session, with a way back to the inherited one. */
export const SetAboveADefault: Story = {
  render: function Render() {
    const inherited: Level = 'medium';
    const [override, setOverride] = useState<Level | undefined>('high');
    return (
      <ThinkingLevelRamp
        options={ALL_LEVELS}
        value={override ?? inherited}
        label="Thinking"
        onChange={setOverride}
        reset={override ? { label: 'Use default', onClick: () => setOverride(undefined) } : undefined}
      />
    );
  },
};

/** No level is set, so the ramp says what runs instead. */
export const UnsetDefault: Story = {
  render: function Render() {
    const [value, setValue] = useState<Level | undefined>();
    return (
      <ThinkingLevelRamp
        options={ALL_LEVELS}
        value={value}
        label="Thinking"
        unsetLabel="Default"
        onChange={setValue}
        reset={value ? { label: 'Use default', onClick: () => setValue(undefined) } : undefined}
      />
    );
  },
};

/** The pill waits on the level you dropped it on until the save lands. */
export const SlowSave: Story = {
  render: () => <ControlledRamp slowSave />,
};

export const Loading: Story = {
  args: { options: ALL_LEVELS, value: undefined, label: 'Thinking', loading: true, onChange: fn() },
};

/** No level can be picked, and the ramp says why. */
export const Unavailable: Story = {
  args: {
    options: ALL_LEVELS,
    value: undefined,
    label: 'Thinking',
    unavailableReason: "The thinking level couldn't be loaded.",
    onChange: fn(),
  },
};
