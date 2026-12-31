import { useState } from 'react';
import type { ComponentProps } from 'react';

import { VideoPlayerBody } from './video-player-body';
import type { VideoPlayerBodyProps } from './video-player-body';
import { raisedSurfaceStyle } from '@/ds/primitives/raised-surface';
import { cn } from '@/lib/utils';

type VideoProps = Omit<VideoPlayerBodyProps, 'onRetry'>;

export type VideoPlayerRootProps = VideoProps & Omit<ComponentProps<'div'>, keyof VideoProps>;

export function VideoPlayerRoot({
  src,
  'aria-label': ariaLabel,
  poster,
  crossOrigin,
  playbackRates,
  renderError,
  className,
  children,
  ...props
}: VideoPlayerRootProps) {
  const [attempt, setAttempt] = useState(0);

  return (
    <div
      {...props}
      data-slot="video-player"
      className={cn(raisedSurfaceStyle, 'overflow-hidden rounded-xl', className)}
    >
      <VideoPlayerBody
        key={`${attempt}:${src}`}
        src={src}
        aria-label={ariaLabel}
        poster={poster}
        crossOrigin={crossOrigin}
        playbackRates={playbackRates}
        renderError={renderError}
        onRetry={() => setAttempt(attempt + 1)}
      >
        {children}
      </VideoPlayerBody>
    </div>
  );
}
