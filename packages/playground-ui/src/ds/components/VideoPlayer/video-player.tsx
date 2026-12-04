import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';

import { DEFAULT_PLAYBACK_RATES, formatVideoTime } from './video-time';
import { Button } from '@/ds/components/Button';
import { EmptyState } from '@/ds/components/EmptyState';
import { Slider } from '@/ds/components/Slider';
import { Spinner } from '@/ds/components/Spinner';
import { Txt } from '@/ds/components/Txt';
import { IconFullscreen1 } from '@/ds/icons/central/IconFullscreen1';
import { IconMinimize45 } from '@/ds/icons/central/IconMinimize45';
import { IconPause } from '@/ds/icons/central/IconPause';
import { IconPlay } from '@/ds/icons/central/IconPlay';
import { IconVolumeFull } from '@/ds/icons/central/IconVolumeFull';
import { IconVolumeOff } from '@/ds/icons/central/IconVolumeOff';

import { cn } from '@/lib/utils';

/** How far the arrow keys move the playhead, in seconds. */
const SEEK_STEP_SECONDS = 5;

export interface VideoPlayerProps {
  src: string;
  /** Names the video for assistive technology. */
  'aria-label': string;
  poster?: string;
  /** `use-credentials` sends cookies when the video comes from another origin. */
  crossOrigin?: '' | 'anonymous' | 'use-credentials';
  /** Speeds the rate button steps through. Defaults to 1×, 1.5×, 2× and 4×. */
  playbackRates?: number[];
  /** What to show when the video can't be loaded, given a function that loads it again. */
  renderError?: (retry: () => void) => ReactNode;
  className?: string;
}

function canFullscreen(): boolean {
  return typeof document !== 'undefined' && document.fullscreenEnabled === true;
}

/**
 * A video with the design system's controls: play, a scrubber, the time, playback speed, mute and fullscreen. It
 * shows a spinner while the video loads or buffers and an error state, with a retry, when it can't be loaded.
 * Focus it to use the keyboard: Space or K plays and pauses, the arrows seek, M mutes and F goes fullscreen.
 */
export function VideoPlayer({
  src,
  'aria-label': ariaLabel,
  poster,
  crossOrigin,
  playbackRates = DEFAULT_PLAYBACK_RATES,
  renderError,
  className,
}: VideoPlayerProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState<number | null>(null);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [fullscreenAvailable] = useState(canFullscreen);

  useEffect(() => {
    const update = () => setFullscreen(document.fullscreenElement === rootRef.current);
    document.addEventListener('fullscreenchange', update);
    return () => document.removeEventListener('fullscreenchange', update);
  }, []);

  // The error state unmounts the video, so leaving it mounts a fresh one that loads again.
  const retry = () => {
    setFailed(false);
    setLoading(true);
    setPlaying(false);
    setTime(0);
    setDuration(null);
  };

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    // play() rejects when a pause interrupts it; the pause is the answer.
    if (video.paused) void video.play().catch(() => {});
    else video.pause();
  };

  const seek = (to: number) => {
    const video = videoRef.current;
    if (!video || duration === null) return;
    const next = Math.min(Math.max(0, to), duration);
    video.currentTime = next;
    setTime(next);
  };

  const toggleMute = () => {
    const video = videoRef.current;
    if (video) video.muted = !video.muted;
  };

  const nextRate = () => {
    const video = videoRef.current;
    if (!video) return;
    const index = playbackRates.indexOf(rate);
    video.playbackRate = playbackRates[(index + 1) % playbackRates.length] ?? 1;
  };

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void rootRef.current?.requestFullscreen();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Buttons and the scrubber keep their own keys.
    if (event.target !== event.currentTarget && event.target !== videoRef.current) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const actions: Record<string, () => void> = {
      ' ': togglePlay,
      k: togglePlay,
      ArrowLeft: () => seek(time - SEEK_STEP_SECONDS),
      ArrowRight: () => seek(time + SEEK_STEP_SECONDS),
      m: toggleMute,
      ...(fullscreenAvailable ? { f: toggleFullscreen } : {}),
    };
    const action = actions[event.key];
    if (!action) return;
    event.preventDefault();
    action();
  };

  if (failed) {
    return (
      <div
        data-slot="video-player"
        data-state="failed"
        className={cn('flex aspect-video items-center justify-center rounded-lg border border-border', className)}
      >
        {renderError ? (
          renderError(retry)
        ) : (
          <EmptyState
            tone="error"
            titleSlot="Couldn't load the video"
            descriptionSlot="Check your connection and try again."
            actionSlot={
              <Button variant="default" onClick={retry}>
                Try again
              </Button>
            }
          />
        )}
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      data-slot="video-player"
      data-state={playing ? 'playing' : 'paused'}
      role="group"
      aria-label={ariaLabel}
      tabIndex={0}
      onKeyDown={onKeyDown}
      className={cn(
        'flex flex-col overflow-hidden rounded-lg border border-border bg-surface-panel outline-hidden',
        'focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-border-focus focus-visible:outline-solid',
        fullscreen && 'rounded-none border-0',
        className,
      )}
    >
      <div className={cn('relative bg-black', fullscreen ? 'min-h-0 flex-1' : 'aspect-video')}>
        <video
          ref={videoRef}
          src={src}
          poster={poster}
          crossOrigin={crossOrigin}
          preload="metadata"
          playsInline
          aria-label={ariaLabel}
          className="size-full cursor-pointer object-contain"
          onClick={togglePlay}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onTimeUpdate={event => setTime(event.currentTarget.currentTime)}
          onDurationChange={event => {
            const value = event.currentTarget.duration;
            setDuration(Number.isFinite(value) ? value : null);
          }}
          onLoadedMetadata={() => setLoading(false)}
          onWaiting={() => setLoading(true)}
          onPlaying={() => setLoading(false)}
          onSeeked={() => setLoading(false)}
          onCanPlay={() => setLoading(false)}
          onVolumeChange={event => setMuted(event.currentTarget.muted)}
          onRateChange={event => setRate(event.currentTarget.playbackRate)}
          onError={() => setFailed(true)}
        />
        {loading && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <Spinner size="lg" className="text-white" aria-label="Loading video" />
          </div>
        )}
      </div>
      <div className="flex items-center gap-2 px-2 py-1.5">
        <Button variant="ghost" size="icon-sm" aria-label={playing ? 'Pause' : 'Play'} onClick={togglePlay}>
          {playing ? <IconPause aria-hidden /> : <IconPlay aria-hidden />}
        </Button>
        <Txt as="span" variant="caption" tone="muted" className="shrink-0 tabular-nums">
          {formatVideoTime(time)}
        </Txt>
        <Slider
          aria-label="Seek"
          className="min-w-0 flex-1"
          min={0}
          max={duration ?? 0}
          step={0.1}
          value={[Math.min(time, duration ?? 0)]}
          disabled={duration === null}
          onValueChange={([next]) => seek(next ?? 0)}
        />
        <Txt as="span" variant="caption" tone="muted" className="shrink-0 tabular-nums">
          {duration === null ? '--:--' : formatVideoTime(duration)}
        </Txt>
        <Button
          variant="ghost"
          size="sm"
          aria-label={`Playback speed ${rate}×`}
          className="shrink-0 tabular-nums"
          onClick={nextRate}
        >
          {`${rate}×`}
        </Button>
        <Button variant="ghost" size="icon-sm" aria-label={muted ? 'Unmute' : 'Mute'} onClick={toggleMute}>
          {muted ? <IconVolumeOff aria-hidden /> : <IconVolumeFull aria-hidden />}
        </Button>
        {fullscreenAvailable && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={fullscreen ? 'Exit full screen' : 'Full screen'}
            onClick={toggleFullscreen}
          >
            {fullscreen ? <IconMinimize45 aria-hidden /> : <IconFullscreen1 aria-hidden />}
          </Button>
        )}
      </div>
    </div>
  );
}
