import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, within } from 'storybook/test';

import { SkillMessage } from './skill-message';
import { ActivityStretchLine } from '@/domains/chat/activity';
import { SignalActivity } from '@/ds/components/ai/activity';

const meta: Meta<typeof SkillMessage> = {
  title: 'AI/Skill message',
  component: SkillMessage,
  parameters: { layout: 'padded' },
};

export default meta;
type Story = StoryObj<typeof SkillMessage>;

const review = { name: 'factory-review', instructions: 'Review the pull request at its current head.' };

function thought(key: string) {
  return (
    <ActivityStretchLine
      members={[
        {
          kind: 'thought',
          key,
          content: { text: 'Checking the review instructions.', redacted: false, streaming: false },
        },
      ]}
      live={false}
    />
  );
}

function fontSize(element: Element) {
  return getComputedStyle(element).fontSize;
}

function iconWidth(group: HTMLElement) {
  const icon = group.querySelector('svg');
  if (!icon) throw new Error('Expected the line to draw an icon');
  return icon.getBoundingClientRect().width;
}

/** In a transcript, a skill reads at the size of the signal and thought lines around it. */
export const InTranscript: Story = {
  render: () => (
    <div className="flex w-160 flex-col items-start">
      <SignalActivity kind="reactive" label="factory-work-item" message="snapshot" appearance="inline" />
      {thought('before')}
      <SkillMessage activation={review} appearance="inline" />
      <SignalActivity kind="reactive" label="factory-phase" message="snapshot" appearance="inline" />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const skill = canvas.getByRole('group', { name: 'Skill: factory-review' });
    const signal = canvas.getByRole('group', { name: 'Signal: Factory work item' });

    const skillLabel = within(skill).getByText('Skill');
    await expect(fontSize(skillLabel)).toBe(fontSize(within(signal).getByText('Factory work item')));
    await expect(fontSize(skillLabel)).toBe(fontSize(canvas.getByText('Thought')));
    await expect(iconWidth(skill)).toBe(iconWidth(signal));
  },
};

/** Outside a transcript, the row keeps its caption size. */
export const Row: Story = {
  render: () => (
    <div className="flex w-160 flex-col items-start gap-4">
      <SkillMessage activation={review} />
      <SignalActivity kind="reactive" label="factory-phase" message="snapshot" appearance="inline" />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const rowLabel = within(canvas.getByRole('group', { name: 'Skill: factory-review' })).getByText('Skill');
    const inlineLabel = within(canvas.getByRole('group', { name: 'Signal: Factory phase' })).getByText('Factory phase');

    await expect(parseFloat(fontSize(rowLabel))).toBeLessThan(parseFloat(fontSize(inlineLabel)));
  },
};
