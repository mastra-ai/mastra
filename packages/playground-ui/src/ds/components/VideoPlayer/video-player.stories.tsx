import type { Meta, StoryObj } from '@storybook/react-vite';

import { VideoPlayer } from './video-player';
import { Button } from '@/ds/components/Button/Button';
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from '@/ds/components/Dialog/dialog';
import { EmptyState } from '@/ds/components/EmptyState/EmptyState';

const SAMPLE_VIDEO = 'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4';
const MISSING_VIDEO = 'https://example.invalid/missing.mp4';
const LONG_VIDEO =
  'https://upload.wikimedia.org/wikipedia/commons/transcoded/c/c0/Big_Buck_Bunny_4K.webm/Big_Buck_Bunny_4K.webm.480p.vp9.webm';

const meta = {
  title: 'Design System/Elements/VideoPlayer',
  component: VideoPlayer,
  args: { src: SAMPLE_VIDEO, 'aria-label': 'Session recording' },
  parameters: { layout: 'padded' },
  decorators: [
    Story => (
      <div className="max-w-3xl">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof VideoPlayer>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const PlaybackRates: Story = {
  args: { playbackRates: [0.5, 1, 2, 8] },
};

export const WithMarkers: Story = {
  args: {
    src: LONG_VIDEO,
    children: (
      <>
        <VideoPlayer.Marker time={8}>Opened the dashboard</VideoPlayer.Marker>
        <VideoPlayer.Marker time={42} tone="info">
          Navigated to Deploys
        </VideoPlayer.Marker>
        <VideoPlayer.Marker time={95}>Clicked Deploy</VideoPlayer.Marker>
        <VideoPlayer.Marker time={131} tone="warning">
          Slow request to /api/deploys
        </VideoPlayer.Marker>
        <VideoPlayer.Marker time={204} tone="destructive">
          Console error
        </VideoPlayer.Marker>
        <VideoPlayer.Marker time={318} tone="success">
          Deploy finished
        </VideoPlayer.Marker>
      </>
    ),
  },
};

export const Failed: Story = {
  args: { src: MISSING_VIDEO },
};

export const CustomError: Story = {
  args: {
    src: MISSING_VIDEO,
    renderError: retry => (
      <EmptyState
        tone="error"
        titleSlot="Couldn’t load the recording"
        descriptionSlot="The link to this recording expired. Reload the session to get a new one."
        actionSlot={<Button onClick={retry}>Retry</Button>}
      />
    ),
  },
};

export const InDialog: Story = {
  render: args => (
    <Dialog defaultOpen>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>Session recording</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <VideoPlayer {...args} />
        </DialogBody>
      </DialogContent>
    </Dialog>
  ),
};
