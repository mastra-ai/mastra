import { useState } from 'react';
import type { ReactNode } from 'react';

import { failureDescriptions } from './video-failure';
import type { VideoFailure } from './video-failure';
import { VideoPlayerError } from './video-player-error';
import { VideoPlayerStage } from './video-player-stage';
import type { VideoPlayerStageProps } from './video-player-stage';

export interface VideoPlayerBodyProps extends Omit<VideoPlayerStageProps, 'onFailure'> {
  renderError?: (retry: () => void) => ReactNode;
  onRetry: () => void;
}

export function VideoPlayerBody({ renderError, onRetry, ...stageProps }: VideoPlayerBodyProps) {
  const [failure, setFailure] = useState<VideoFailure>();

  return (
    <>
      {/* Mounted before a failure so screen readers announce it; the visible error keeps its Retry. */}
      <span aria-live="assertive" aria-atomic="true" className="sr-only" data-slot="video-player-announcer">
        {failure ? `Couldn’t load the video. ${failureDescriptions[failure]}` : ''}
      </span>
      {failure ? (
        <div data-state="failed" className="flex aspect-video items-center justify-center">
          {renderError ? renderError(onRetry) : <VideoPlayerError failure={failure} onRetry={onRetry} />}
        </div>
      ) : (
        <VideoPlayerStage {...stageProps} onFailure={setFailure} />
      )}
    </>
  );
}
