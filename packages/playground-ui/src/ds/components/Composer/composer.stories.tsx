import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import { ComposerModeStates, ComposerPreview } from '../../../../.storybook/fixtures/composer';

import { Button } from '../Button';
import { Composer, ComposerActions, ComposerBox, ComposerInput, ComposerRing } from './composer';
import { IconArrowUp } from '@/ds/icons/central/IconArrowUp';

const meta: Meta<typeof Composer> = {
  title: 'AI/Composer',
  component: Composer,
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          'ComposerRing owns the rim: it lights from the top on hover and focus, and while busy faint mono threads of light wander its top edge around the centre, so it always reads as working. ComposerInput grows with the draft up to maxHeight. Compose the shared surface, input, and actions with application-owned controls, draft state, attachments, and send/cancel callbacks. See [Attachments in the composer](?path=/docs/ai-attachments-in-the-composer--docs) for the shared Studio and Factory attachment cards, previews, and removal controls. Changing mode never implies a running state. The interactive previews simulate sending and stopping; they do not call an agent.',
      },
    },
  },
};

export default meta;
type Story = StoryObj<typeof Composer>;

export const Empty: Story = {
  render: () => (
    <Composer aria-label="Message composer">
      <ComposerBox>
        <ComposerInput aria-label="Message" placeholder="Enter your message" />
        <ComposerActions>
          <span />
          <Button type="submit" size="icon-md" aria-label="Send message" disabled>
            <IconArrowUp />
          </Button>
        </ComposerActions>
      </ComposerBox>
    </Composer>
  ),
};

/** Closed to typing until the current run ends. */
export const DisabledAndRunning: Story = {
  render: () => (
    <Composer aria-label="Message composer">
      <ComposerBox sendingPulseKey={1}>
        <ComposerInput aria-label="Message" value="Waiting for the current run..." disabled readOnly />
        <ComposerActions>
          <span className="text-caption text-muted-foreground">Running</span>
          <Button type="button" size="md">
            Cancel
          </Button>
        </ComposerActions>
      </ComposerBox>
    </Composer>
  ),
};

const RingStory = ({ busy }: { busy: boolean }) => (
  <Composer aria-label="Message composer">
    <ComposerRing busy={busy}>
      <ComposerBox>
        <ComposerInput aria-label="Message" placeholder="Enter your message" />
        <ComposerActions>
          <span />
          <Button type="submit" size="icon-md" aria-label="Send message">
            <IconArrowUp />
          </Button>
        </ComposerActions>
      </ComposerBox>
    </ComposerRing>
  </Composer>
);

/** At rest, the rim lights only on hover and focus. */
export const RingIdle: Story = {
  render: () => <RingStory busy={false} />,
};

/** While a run is working, light keeps moving along the top edge. */
export const RingBusy: Story = {
  render: () => <RingStory busy />,
};

/** Each mode, at rest and running. */
export const ModeStates: Story = {
  render: () => <ComposerModeStates />,
};

/** The same in the light theme. */
export const ModeStatesLight: Story = {
  ...ModeStates,
  globals: { theme: 'light' },
};

/** Picks a mode, sends a draft of two lines, then stops the reply. */
export const WithModeControls: Story = {
  render: () => <ComposerPreview />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('combobox', { name: 'Session mode' }));
    await userEvent.click(await within(canvasElement.ownerDocument.body).findByRole('option', { name: 'Plan' }));
    await expect(canvas.getByRole('combobox', { name: 'Session mode' })).toHaveTextContent('Plan');
    const input = canvas.getByRole('textbox', { name: 'Message' });
    await userEvent.type(input, 'Review this plan.{shift>}{enter}{/shift}Keep both lines.');
    await expect(input).toHaveValue('Review this plan.\nKeep both lines.');
    await userEvent.keyboard('{enter}');
    await expect(input).toHaveValue('');
    await userEvent.click(canvas.getByRole('button', { name: 'Stop response' }));
    await expect(input).toHaveFocus();
    await expect(canvas.getByRole('combobox', { name: 'Session mode' })).toHaveTextContent('Plan');
  },
};

export const WithModelAndVoiceControls: Story = {
  render: () => <ComposerPreview controls="model" />,
};

export const Disabled: Story = {
  render: () => <ComposerPreview disabled />,
};

/** A mode the app defines itself keeps its own name. */
export const CustomMode: Story = {
  render: () => <ComposerPreview mode="review" />,
};
