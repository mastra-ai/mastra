import { failureDescriptions } from './video-failure';
import type { VideoFailure } from './video-failure';
import { Button } from '@/ds/components/Button/Button';
import { EmptyState } from '@/ds/components/EmptyState/EmptyState';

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
      actionSlot={
        <Button type="button" onClick={onRetry}>
          Retry
        </Button>
      }
    />
  );
}
