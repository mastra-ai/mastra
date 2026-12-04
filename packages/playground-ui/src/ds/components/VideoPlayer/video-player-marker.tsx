import { use } from 'react';
import type { ReactNode } from 'react';

import { VideoPlayerDurationContext } from './video-player-duration-context';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip/tooltip';
import { Txt } from '@/ds/components/Txt/Txt';
import { cn } from '@/lib/utils';
import { formatTimecode } from '@/utils/duration';

export type VideoPlayerMarkerTone = 'neutral' | 'info' | 'success' | 'warning' | 'destructive';

const toneClasses = {
  neutral: 'bg-muted-foreground',
  info: 'bg-info-indicator',
  success: 'bg-success-indicator',
  warning: 'bg-warning-indicator',
  destructive: 'bg-destructive-indicator',
} satisfies Record<VideoPlayerMarkerTone, string>;

export interface VideoPlayerMarkerProps {
  time: number;
  tone?: VideoPlayerMarkerTone;
  children: ReactNode;
}

function isWithin(time: number, duration: number) {
  return Number.isFinite(time) && time >= 0 && time <= duration;
}

export function VideoPlayerMarker({ time, tone = 'neutral', children }: VideoPlayerMarkerProps) {
  const duration = use(VideoPlayerDurationContext);
  if (duration === undefined || !isWithin(time, duration)) return null;

  const position = (time / duration) * 100;
  const timecode = formatTimecode(time * 1_000);

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            tabIndex={-1}
            data-slot="video-player-marker"
            data-time={time}
            style={{ left: `${position}%` }}
            className={cn(
              'absolute top-1/2 z-10 size-2 -translate-1/2 cursor-pointer rounded-full ring-2 ring-card',
              'after:absolute after:-inset-1.5 after:content-[""]',
              'transition-transform duration-fast ease-out-custom hover:scale-150 motion-reduce:transition-none',
              toneClasses[tone],
            )}
          />
        }
      >
        <span className="sr-only">
          {children}, {timecode}
        </span>
      </TooltipTrigger>
      <TooltipContent>
        <span className="flex max-w-xs items-baseline gap-2">
          <span className="min-w-0 wrap-anywhere">{children}</span>
          <Txt as="span" variant="caption" tone="muted" font="mono" className="shrink-0">
            {timecode}
          </Txt>
        </span>
      </TooltipContent>
    </Tooltip>
  );
}
