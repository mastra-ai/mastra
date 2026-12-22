import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { expect, fn, userEvent, within } from 'storybook/test';

import { SessionComposer } from './session-composer';
import type { SessionComposerProps } from './session-composer';
import { TooltipProvider } from '@/ds/components/Tooltip';

const image = {
  id: 'pending-image-1',
  data: 'iVBORw0KGgoAAAANSUhEUgAAADAAAAAgCAIAAADbtmxLAAAAR0lEQVR42mOoWPAMK3LLO4EV0Vo9w6iDRh006qAR56CBshiX+lEHjTpo1EEjz0GjJfWog0YdNOqg0fbQaNUx6qBRB41wBwEArAlulwwh5z0AAAAASUVORK5CYII=',
  mediaType: 'image/png',
  filename: 'ledger-export.png',
};

/** The host's side: it owns the draft and the images. */
function HostedComposer(props: SessionComposerProps) {
  const [draft, setDraft] = useState('');
  const [images, setImages] = useState(props.images);
  return (
    <SessionComposer
      {...props}
      sendDisabled={props.sendDisabled || (!draft && images.length === 0)}
      images={images}
      onRemoveImage={id => {
        props.onRemoveImage(id);
        setImages(current => current.filter(entry => entry.id !== id));
      }}
      onSubmit={event => {
        event.preventDefault();
        props.onSubmit(event);
        setDraft('');
      }}
      input={{ ...props.input, value: draft, onChange: event => setDraft(event.target.value) }}
    />
  );
}

const meta = {
  title: 'AI/Transcript/Session Composer',
  component: SessionComposer,
  render: args => <HostedComposer {...args} />,
  args: {
    onSubmit: fn(),
    busy: false,
    images: [],
    onRemoveImage: fn(),
    onAddFiles: fn(),
    input: { variant: 'inline', placeholder: 'Ask Mastra Code' },
    showAbort: false,
    sendDisabled: false,
    onAbort: fn(),
  },
  argTypes: {
    connectionNotice: { description: 'The session lost its connection. The notice covers the busy ring.' },
    onAddFiles: { description: 'Adds the attach menu.' },
    actions: { description: "The host's controls before Send, such as the model picker or the microphone." },
    status: { description: 'A row under the composer.' },
    sendTitle: { description: 'Why Send is off.' },
  },
  decorators: [
    Story => (
      <TooltipProvider>
        <div className="mx-auto w-full max-w-3xl p-4 pt-16">
          <Story />
        </div>
      </TooltipProvider>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          "The layout of a session's composer, shared by Factory's sessions and the page that shows while a session opens. The host owns the draft and sending; Factory's own composer is under Factory/Session/Composer.",
      },
    },
  },
} satisfies Meta<typeof SessionComposer>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Ready: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('button', { name: 'Send message' })).toBeDisabled();
    await userEvent.type(canvas.getByRole('textbox', { name: 'Message' }), 'Add a CSV export');
    await userEvent.click(canvas.getByRole('button', { name: 'Send message' }));
    await expect(args.onSubmit).toHaveBeenCalledOnce();
  },
};

/** The agent is working and nothing is typed, so Send stops it instead. */
export const Working: Story = {
  args: { busy: true, showAbort: true, input: { variant: 'inline', placeholder: 'Steer the agent' } },
  play: async ({ canvasElement, args }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Abort' }));
    await expect(args.onAbort).toHaveBeenCalledOnce();
  },
};

/** Images wait in the composer until they are sent, and open in a preview. */
export const WithImages: Story = {
  args: { images: [image, { ...image, id: 'pending-image-2', filename: 'ledger-import.png' }] },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: /remove ledger-import\.png/i }));
    await expect(args.onRemoveImage).toHaveBeenCalledWith('pending-image-2');
    await expect(canvas.queryByRole('button', { name: /remove ledger-import\.png/i })).not.toBeInTheDocument();
    await expect(canvas.getByRole('button', { name: /remove ledger-export\.png/i })).toBeInTheDocument();
  },
};

export const Reconnecting: Story = {
  args: { connectionNotice: 'reconnecting', busy: true, sendDisabled: true },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('status')).toHaveTextContent('Reconnecting…');
  },
};

export const ConnectionLost: Story = {
  args: { connectionNotice: 'error', sendDisabled: true },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('status')).toHaveTextContent('Connection lost');
  },
};

/** While a session opens, the person can already type. Send says what it waits for. */
export const OpeningSession: Story = {
  args: {
    busy: true,
    sendDisabled: true,
    sendTitle: 'Loading session',
    onAddFiles: undefined,
    input: { variant: 'inline', placeholder: 'Ask the agent' },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByRole('textbox', { name: 'Message' }), 'Add a CSV export');
    const send = canvas.getByRole('button', { name: 'Send message' });
    await expect(send).toBeDisabled();
    await expect(send).toHaveAttribute('title', 'Loading session');
  },
};
