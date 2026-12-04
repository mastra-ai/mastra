import { useState } from 'react';
import type { ReactNode } from 'react';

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

  if (failure) {
    return (
      <div data-state="failed" className="flex aspect-video items-center justify-center">
        {renderError ? renderError(onRetry) : <VideoPlayerError failure={failure} onRetry={onRetry} />}
      </div>
    );
  }

  return <VideoPlayerStage {...stageProps} onFailure={setFailure} />;
}
