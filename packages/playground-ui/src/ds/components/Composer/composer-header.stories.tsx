import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';

import { Button } from '../Button';
import { Checkbox } from '../Checkbox';
import { Spinner } from '../Spinner';
import { Composer, ComposerActions, ComposerBox, ComposerInput, ComposerRing } from './composer';
import { ComposerHeader, ComposerHeaderContent, ComposerHeaderRow } from './composer-header';
import { IconUser } from '@/ds/icons/central/IconUser';

const meta: Meta<typeof ComposerHeader> = {
  title: 'AI/Composer/Header',
  component: ComposerHeader,
  // The header floats above the composer, over whatever sits there, so leave it room.
  decorators: [
    Story => (
      <div className="flex min-h-80 flex-col justify-end">
        <Story />
      </div>
    ),
  ],
  parameters: {
    layout: 'padded',
    // The stories lay out their own examples, so there are no props to change here.
    controls: { disable: true },
    docs: {
      description: {
        component:
          'Compose optional context above ComposerRing or ComposerBox. The header floats over the content above the composer, so opening it never moves a transcript. It owns its surface, width, spacing, and joined edge. Rows, content, and actions accept arbitrary children. Callers own data, visibility, and live announcements; a header with no rendered children collapses automatically. Use type="button" for header actions inside the composer form.',
      },
    },
  },
};

export default meta;
type Story = StoryObj<typeof ComposerHeader>;

/** The session lost its connection, so the composer waits. */
export const ConnectionStatus: Story = {
  render: () => (
    <Composer aria-label="Message composer">
      <ComposerHeader>
        <ComposerHeaderRow role="status" aria-live="polite">
          <Spinner size="sm" aria-hidden="true" role="presentation" />
          <ComposerHeaderContent>Reconnecting…</ComposerHeaderContent>
        </ComposerHeaderRow>
      </ComposerHeader>
      <ComposerRing>
        <ComposerBox>
          <ComposerInput aria-label="Message" placeholder="Write a message" disabled />
          <ComposerActions />
        </ComposerBox>
      </ComposerRing>
    </Composer>
  ),
};

/** The header floats over what is above it instead of pushing it. */
export const OverContent: Story = {
  render: () => (
    <div className="flex h-64 flex-col justify-end gap-2">
      <p className="text-body-sm text-muted-foreground">The header floats over this content instead of pushing it.</p>
      <Composer aria-label="Message composer">
        <ComposerHeader>
          <ComposerHeaderRow role="status" aria-live="polite">
            <Spinner size="sm" aria-hidden="true" role="presentation" />
            <ComposerHeaderContent>Reconnecting…</ComposerHeaderContent>
          </ComposerHeaderRow>
        </ComposerHeader>
        <ComposerRing>
          <ComposerBox>
            <ComposerInput aria-label="Message" placeholder="Keep typing while reconnecting" />
            <ComposerActions />
          </ComposerBox>
        </ComposerRing>
      </Composer>
    </div>
  ),
};

function OwnershipRow() {
  return (
    <ComposerHeaderRow>
      <IconUser aria-hidden="true" />
      <ComposerHeaderContent>You're viewing Sam's session.</ComposerHeaderContent>
    </ComposerHeaderRow>
  );
}

/** Several rows share one header. */
export const OwnershipAndTasks: Story = {
  render: () => (
    <Composer aria-label="Message composer" onSubmit={event => event.preventDefault()}>
      <ComposerHeader>
        <OwnershipRow />
        <ComposerHeaderRow>
          <ComposerHeaderContent>
            <details open>
              <summary>Session tasks</summary>
              <ul className="mt-2 flex flex-col gap-2">
                <li>
                  <label className="flex items-center gap-2">
                    <Checkbox defaultChecked />
                    Review the existing implementation
                  </label>
                </li>
                <li>
                  <label className="flex items-center gap-2">
                    <Checkbox />
                    Verify the proposed changes
                  </label>
                </li>
              </ul>
            </details>
          </ComposerHeaderContent>
        </ComposerHeaderRow>
      </ComposerHeader>
      <ComposerRing>
        <ComposerBox>
          <ComposerInput aria-label="Message" placeholder="Steer the agent" />
          <ComposerActions>
            <Button type="submit" size="sm">
              Send message
            </Button>
          </ComposerActions>
        </ComposerBox>
      </ComposerRing>
    </Composer>
  ),
};

function OptionalContext() {
  return (
    <ComposerHeaderRow>
      <ComposerHeaderContent>Optional session context</ComposerHeaderContent>
    </ComposerHeaderRow>
  );
}

function ToggleHeaderPreview() {
  const [visible, setVisible] = useState(true);

  return (
    <div className="flex flex-col gap-4">
      <Composer aria-label="Message composer">
        <ComposerHeader open={visible}>
          <OptionalContext />
        </ComposerHeader>
        <ComposerBox>
          <ComposerInput aria-label="Message" placeholder="Your draft stays when context changes" />
          <ComposerActions />
        </ComposerBox>
      </Composer>
      {/* Below the composer: the open header floats over whatever sits above it. */}
      <Button type="button" size="sm" onClick={() => setVisible(!visible)}>
        Toggle context
      </Button>
    </div>
  );
}

/** The header closes when it has nothing to show, and the draft stays. */
export const ConditionalContent: Story = {
  render: () => <ToggleHeaderPreview />,
};
