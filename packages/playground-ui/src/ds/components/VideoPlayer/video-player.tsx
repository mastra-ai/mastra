import { useState } from 'react';
import type { ComponentProps } from 'react';

import { VideoPlayerBody } from './video-player-body';
import type { VideoPlayerBodyProps } from './video-player-body';
import { raisedSurfaceStyle } from '@/ds/primitives/raised-surface';
import { cn } from '@/lib/utils';

type VideoProps = Omit<VideoPlayerBodyProps, 'onRetry'>;

export type VideoPlayerProps = VideoProps & Omit<ComponentProps<'div'>, keyof VideoProps | 'children'>;

export function VideoPlayer({
  src,
  'aria-label': ariaLabel,
  poster,
  crossOrigin,
  playbackRates,
  renderError,
  className,
  ...props
}: VideoPlayerProps) {
  const [attempt, setAttempt] = useState(0);

  return (
    <div
      {...props}
      data-slot="video-player"
      className={cn(raisedSurfaceStyle, 'overflow-hidden rounded-xl', className)}
    >
      <VideoPlayerBody
        key={attempt}
        src={src}
        aria-label={ariaLabel}
        poster={poster}
        crossOrigin={crossOrigin}
        playbackRates={playbackRates}
        renderError={renderError}
        onRetry={() => setAttempt(attempt + 1)}
      />
    </div>
  );
}
