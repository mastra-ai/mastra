import { Slider as SliderPrimitive } from '@base-ui/react/slider';
import { useRef } from 'react';
import type { MouseEvent, PointerEvent, ReactNode } from 'react';

import { VideoPlayerDurationContext } from './video-player-duration-context';
import { overlaySurfaceStyle } from '@/ds/primitives/raised-surface';
import { heightTransition } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';
import { formatTimecode } from '@/utils/duration';

export const SEEK_STEP_SECONDS = 5;

export interface VideoPlayerScrubberProps {
  time: number;
  duration?: number;
  bufferedEnd: number;
  onSeek: (time: number) => void;
  children?: ReactNode;
}

function percentOf(value: number, duration?: number) {
  if (!duration) return 0;
  return Math.min(Math.max(0, value / duration), 1) * 100;
}

interface PressedMarker {
  time: number;
  clientX: number;
}

const CLICK_SLOP_PX = 4;

function markerAt(target: EventTarget) {
  if (!(target instanceof Element)) return undefined;
  return target.closest<HTMLElement>('[data-slot="video-player-marker"]') ?? undefined;
}

function firstValue(value: number | readonly number[]) {
  return [value].flat()[0] ?? 0;
}

export function VideoPlayerScrubber({ time, duration, bufferedEnd, onSeek, children }: VideoPlayerScrubberProps) {
  const hoverTimeRef = useRef<HTMLDivElement>(null);
  const pressedMarkerRef = useRef<PressedMarker>(undefined);

  function followPointer(event: PointerEvent<HTMLDivElement>) {
    const bubble = hoverTimeRef.current;
    if (!bubble || !duration) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const offset = Math.min(Math.max(0, event.clientX - bounds.left), bounds.width);
    bubble.textContent = formatTimecode((offset / bounds.width) * duration * 1_000);
    const half = bubble.offsetWidth / 2;
    bubble.style.left = `${Math.min(Math.max(half, offset), bounds.width - half)}px`;
  }

  function pressMarker(event: PointerEvent<HTMLDivElement>) {
    const marker = markerAt(event.target);
    pressedMarkerRef.current = marker ? { time: Number(marker.dataset.time), clientX: event.clientX } : undefined;
  }

  function releaseOnMarker(event: PointerEvent<HTMLDivElement>) {
    const pressed = pressedMarkerRef.current;
    pressedMarkerRef.current = undefined;
    if (pressed && Math.abs(event.clientX - pressed.clientX) <= CLICK_SLOP_PX) onSeek(pressed.time);
  }

  function activateMarker(event: MouseEvent<HTMLDivElement>) {
    const marker = markerAt(event.target);
    if (marker) onSeek(Number(marker.dataset.time));
  }

  return (
    <SliderPrimitive.Root
      value={[Math.min(time, duration ?? 0)]}
      min={0}
      max={duration ?? 1}
      step={0.1}
      largeStep={SEEK_STEP_SECONDS}
      disabled={duration === undefined}
      thumbAlignment="center"
      onValueChange={value => onSeek(firstValue(value))}
      className="group/scrubber relative w-full"
    >
      <SliderPrimitive.Control
        onPointerMove={followPointer}
        onPointerDownCapture={pressMarker}
        onPointerUpCapture={releaseOnMarker}
        onClick={activateMarker}
        className="relative flex h-6 w-full cursor-pointer touch-none items-center select-none data-[disabled]:cursor-default"
      >
        <SliderPrimitive.Track
          className={cn(
            'relative h-1 w-full overflow-hidden rounded-full bg-fill select-none',
            heightTransition,
            'group-hover/scrubber:h-1.5 group-has-[:focus-visible]/scrubber:h-1.5 group-data-[dragging]/scrubber:h-1.5',
          )}
        >
          <div
            data-slot="video-player-buffered"
            className="absolute inset-y-0 left-0 bg-fill-strong"
            style={{ width: `${percentOf(bufferedEnd, duration)}%` }}
          />
          <SliderPrimitive.Indicator className="bg-foreground select-none" />
        </SliderPrimitive.Track>
        <VideoPlayerDurationContext value={duration}>{children}</VideoPlayerDurationContext>
        <SliderPrimitive.Thumb
          aria-label="Seek"
          getAriaValueText={(_, value) =>
            `${formatTimecode(value * 1_000)} of ${formatTimecode((duration ?? 0) * 1_000)}`
          }
          className={cn(
            'relative z-20 block size-3 scale-0 rounded-full bg-foreground outline-hidden select-none',
            'transition-transform duration-fast ease-out-custom motion-reduce:transition-none',
            'group-hover/scrubber:scale-100 group-data-[dragging]/scrubber:scale-100 has-[:focus-visible]:scale-100',
            'has-[:focus-visible]:outline-1 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-border-focus has-[:focus-visible]:outline-solid',
            'data-[disabled]:hidden',
          )}
        />
      </SliderPrimitive.Control>
      <div
        ref={hoverTimeRef}
        aria-hidden
        className={cn(
          'pointer-events-none absolute bottom-full z-30 -translate-x-1/2 rounded-lg px-2 py-1 font-mono text-caption text-foreground',
          overlaySurfaceStyle,
          'invisible group-hover/scrubber:visible group-data-[dragging]/scrubber:visible',
          'group-has-[[data-slot=video-player-marker]:hover]/scrubber:invisible group-data-[disabled]/scrubber:invisible',
        )}
      />
    </SliderPrimitive.Root>
  );
}
