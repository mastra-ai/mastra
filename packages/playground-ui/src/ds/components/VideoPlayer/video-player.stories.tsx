import type { Meta, StoryObj } from '@storybook/react-vite';

import { VideoPlayer } from './video-player';

const SAMPLE = 'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4';

const meta: Meta<typeof VideoPlayer> = {
  title: 'Design System/Elements/VideoPlayer',
  component: VideoPlayer,
  args: { src: SAMPLE, 'aria-label': 'Sample video' },
  parameters: { layout: 'padded' },
  decorators: [
    Story => (
      <div className="max-w-3xl">
        <Story />
      </div>
    ),
  ],
};

export default meta;
type Story = StoryObj<typeof VideoPlayer>;

export const Default: Story = {};

export const PlaybackRates: Story = {
  args: { playbackRates: [0.5, 1, 2, 8] },
};

export const Failed: Story = {
  args: { src: 'https://example.invalid/missing.mp4' },
};
