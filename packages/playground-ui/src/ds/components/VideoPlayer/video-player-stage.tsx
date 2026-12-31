import { useId, useRef, useState, useSyncExternalStore } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';

import { getVideoFailure } from './video-failure';
import type { VideoFailure } from './video-failure';
import { findAdjacentMarkerTime, readMarkerTimes } from './video-markers';
import type { MarkerDirection } from './video-markers';
import { SEEK_STEP_SECONDS, VideoPlayerScrubber } from './video-player-scrubber';
import { Button } from '@/ds/components/Button/Button';
import { ShortcutHint } from '@/ds/components/Kbd/shortcut-hint';
import { Spinner } from '@/ds/components/Spinner/spinner';
import { Txt } from '@/ds/components/Txt/Txt';
import { IconFullscreen1 } from '@/ds/icons/central/IconFullscreen1';
import { IconMinimize45 } from '@/ds/icons/central/IconMinimize45';
import { IconPause } from '@/ds/icons/central/IconPause';
import { IconPlay } from '@/ds/icons/central/IconPlay';
import { IconVolumeFull } from '@/ds/icons/central/IconVolumeFull';
import { IconVolumeOff } from '@/ds/icons/central/IconVolumeOff';
import { frameFillStyle } from '@/ds/primitives/raised-surface';
import { focusRingInset } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';
import { formatTimecode } from '@/utils/duration';

const DEFAULT_PLAYBACK_RATES = [1, 1.5, 2, 4];

export interface VideoPlayerStageProps {
  src: string;
  'aria-label': string;
  poster?: string;
  crossOrigin?: '' | 'anonymous' | 'use-credentials';
  playbackRates?: number[];
  onFailure: (failure: VideoFailure) => void;
  children?: ReactNode;
}

function subscribeToFullscreen(onChange: () => void) {
  document.addEventListener('fullscreenchange', onChange);
  return () => document.removeEventListener('fullscreenchange', onChange);
}

function isFullscreenEnabled() {
  return document.fullscreenEnabled === true;
}

// Support doesn't change while the page is open; the server and hydration render without it.
function subscribeToNothing() {
  return () => {};
}

function nextPlaybackRate(rates: number[], current: number) {
  return rates[(rates.indexOf(current) + 1) % rates.length] ?? current;
}

function ignorePlayInterruptedByPause() {}

function bufferedEndAt(video: HTMLVideoElement) {
  const { buffered, currentTime } = video;
  for (let index = 0; index < buffered.length; index++) {
    if (buffered.start(index) <= currentTime && currentTime <= buffered.end(index)) return buffered.end(index);
  }
  return 0;
}

function seekableLength(duration: number) {
  return Number.isFinite(duration) && duration > 0 ? duration : undefined;
}

export function VideoPlayerStage({
  src,
  'aria-label': ariaLabel,
  poster,
  crossOrigin,
  playbackRates = DEFAULT_PLAYBACK_RATES,
  onFailure,
  children,
}: VideoPlayerStageProps) {
  const stageId = useId();
  const stageRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [loading, setLoading] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState<number>();
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  // The exact time of the last seek made while paused. Browsers can report currentTime on a coarse clock (Firefox
  // rounds it to a few ms), so marker jumps start from here instead, until playback moves on.
  const pausedAtRef = useRef<number>(undefined);
  const fullscreenEnabled = useSyncExternalStore(subscribeToNothing, isFullscreenEnabled, () => false);
  const fullscreen = useSyncExternalStore(
    subscribeToFullscreen,
    () => document.fullscreenElement?.id === stageId,
    () => false,
  );

  const playLabel = playing ? 'Pause' : 'Play';
  const muteLabel = muted ? 'Unmute' : 'Mute';
  const fullscreenLabel = fullscreen ? 'Exit full screen' : 'Full screen';

  function togglePlay() {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) video.play().catch(ignorePlayInterruptedByPause);
    else video.pause();
  }

  function seek(to: number) {
    const video = videoRef.current;
    if (!video || duration === undefined) return;
    const next = Math.min(Math.max(0, to), duration);
    video.currentTime = next;
    pausedAtRef.current = video.paused ? next : undefined;
    setTime(next);
  }

  function jumpToMarker(direction: MarkerDirection) {
    const stage = stageRef.current;
    if (!stage) return false;
    const origin = playing ? time : (pausedAtRef.current ?? time);
    const target = findAdjacentMarkerTime(readMarkerTimes(stage), origin, direction);
    if (target === undefined) return false;
    seek(target);
    return true;
  }

  function toggleMute() {
    const video = videoRef.current;
    if (video) video.muted = !video.muted;
  }

  function stepPlaybackRate() {
    const video = videoRef.current;
    if (video) video.playbackRate = nextPlaybackRate(playbackRates, rate);
  }

  function toggleFullscreen() {
    if (fullscreen) void document.exitFullscreen();
    else void stageRef.current?.requestFullscreen();
  }

  function runShortcut(key: string, shiftKey: boolean) {
    if (shiftKey && key === 'ArrowLeft') return jumpToMarker('previous');
    if (shiftKey && key === 'ArrowRight') return jumpToMarker('next');
    switch (key) {
      case ' ':
      case 'k':
        togglePlay();
        return true;
      case 'ArrowLeft':
        seek(time - SEEK_STEP_SECONDS);
        return true;
      case 'ArrowRight':
        seek(time + SEEK_STEP_SECONDS);
        return true;
      case 'm':
        toggleMute();
        return true;
      case 'f':
        if (!fullscreenEnabled) return false;
        toggleFullscreen();
        return true;
      default:
        return false;
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const keyOnOwnControl = event.target !== event.currentTarget;
    if (keyOnOwnControl) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (runShortcut(event.key, event.shiftKey)) event.preventDefault();
  }

  return (
    <div
      ref={stageRef}
      id={stageId}
      role="group"
      aria-label={ariaLabel}
      tabIndex={0}
      data-state={playing ? 'playing' : 'paused'}
      onKeyDown={handleKeyDown}
      className={cn('flex flex-col rounded-xl', focusRingInset, fullscreen && cn(frameFillStyle, 'rounded-none'))}
    >
      <div className={cn('relative', fullscreen ? 'min-h-0 flex-1' : 'aspect-video')}>
        <video
          ref={videoRef}
          src={src}
          poster={poster}
          crossOrigin={crossOrigin}
          preload="metadata"
          playsInline
          className="size-full cursor-pointer object-contain"
          onClick={togglePlay}
          onPlay={() => {
            pausedAtRef.current = undefined;
            setPlaying(true);
          }}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onTimeUpdate={event => setTime(event.currentTarget.currentTime)}
          onProgress={event => setBufferedEnd(bufferedEndAt(event.currentTarget))}
          onDurationChange={event => setDuration(seekableLength(event.currentTarget.duration))}
          onLoadedMetadata={() => setLoading(false)}
          onCanPlay={() => setLoading(false)}
          onPlaying={() => setLoading(false)}
          onSeeked={() => setLoading(false)}
          onWaiting={() => setLoading(true)}
          onVolumeChange={event => setMuted(event.currentTarget.muted)}
          onRateChange={event => setRate(event.currentTarget.playbackRate)}
          onError={event => onFailure(getVideoFailure(event.currentTarget.error?.code))}
        />
        {loading && (
          <div className="pointer-events-none absolute inset-0">
            <Spinner fill size="lg" aria-label="Loading video" />
          </div>
        )}
      </div>
      <div className="px-3">
        <VideoPlayerScrubber time={time} duration={duration} bufferedEnd={bufferedEnd} onSeek={seek}>
          {children}
        </VideoPlayerScrubber>
      </div>
      <div className="flex items-center gap-1 px-2 pb-1.5">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={playLabel}
          tooltip={<ShortcutHint label={playLabel} shortcut="K" />}
          onClick={togglePlay}
        >
          {playing ? <IconPause /> : <IconPlay />}
        </Button>
        <span className="flex shrink-0 items-center gap-1 px-1">
          <Txt as="span" variant="caption" font="mono">
            {formatTimecode(time * 1_000)}
          </Txt>
          <Txt as="span" variant="caption" tone="faint">
            /
          </Txt>
          <Txt as="span" variant="caption" tone="muted" font="mono">
            {duration === undefined ? '--:--' : formatTimecode(duration * 1_000)}
          </Txt>
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={`Playback speed ${rate}×`}
          tooltip="Playback speed"
          className="ml-auto shrink-0"
          onClick={stepPlaybackRate}
        >
          {`${rate}×`}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={muteLabel}
          tooltip={<ShortcutHint label={muteLabel} shortcut="M" />}
          onClick={toggleMute}
        >
          {muted ? <IconVolumeOff /> : <IconVolumeFull />}
        </Button>
        {fullscreenEnabled && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={fullscreenLabel}
            tooltip={<ShortcutHint label={fullscreenLabel} shortcut="F" />}
            onClick={toggleFullscreen}
          >
            {fullscreen ? <IconMinimize45 /> : <IconFullscreen1 />}
          </Button>
        )}
      </div>
    </div>
  );
}
