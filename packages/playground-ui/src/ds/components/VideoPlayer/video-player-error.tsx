import type { VideoFailure } from './video-failure';
import { Button } from '@/ds/components/Button/Button';
import { EmptyState } from '@/ds/components/EmptyState/EmptyState';

const failureDescriptions = {
  network: 'The connection dropped while the video loaded. Check your connection, then retry.',
  decode: 'This browser couldn’t decode the video. Retry, or open it in another browser.',
  unplayable: 'The server didn’t return a video this browser can play. Retry, and reload the page if it fails again.',
} satisfies Record<VideoFailure, string>;

export interface VideoPlayerErrorProps {
  failure: VideoFailure;
  onRetry: () => void;
}

export function VideoPlayerError({ failure, onRetry }: VideoPlayerErrorProps) {
  return (
    <EmptyState
      tone="error"
      titleSlot="Couldn’t load the video"
      descriptionSlot={failureDescriptions[failure]}
      actionSlot={<Button onClick={onRetry}>Retry</Button>}
    />
  );
}
