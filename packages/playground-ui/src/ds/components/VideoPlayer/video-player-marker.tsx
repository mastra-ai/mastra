import { use } from 'react';
import type { PointerEvent, ReactNode } from 'react';

import { VideoPlayerTimelineContext } from './video-player-timeline-context';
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

function stopScrubberDrag(event: PointerEvent) {
  event.stopPropagation();
}

export function VideoPlayerMarker({ time, tone = 'neutral', children }: VideoPlayerMarkerProps) {
  const timeline = use(VideoPlayerTimelineContext);
  if (!timeline) return null;

  const position = Math.min(Math.max(0, time / timeline.duration), 1) * 100;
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
            onPointerDown={stopScrubberDrag}
            onClick={() => timeline.seek(time)}
          />
        }
      >
        <span className="sr-only">
          {children}, {timecode}
        </span>
      </TooltipTrigger>
      <TooltipContent>
        <span className="flex items-center gap-2">
          {children}
          <Txt as="span" variant="caption" tone="muted" font="mono">
            {timecode}
          </Txt>
        </span>
      </TooltipContent>
    </Tooltip>
  );
}
