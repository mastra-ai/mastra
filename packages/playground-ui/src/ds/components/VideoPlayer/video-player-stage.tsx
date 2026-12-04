import { useRef, useState, useSyncExternalStore } from 'react';
import type { KeyboardEvent } from 'react';

import { getVideoFailure } from './video-failure';
import type { VideoFailure } from './video-failure';
import { Button } from '@/ds/components/Button/Button';
import { ShortcutHint } from '@/ds/components/Kbd/shortcut-hint';
import { Slider } from '@/ds/components/Slider/slider';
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

const SEEK_STEP_SECONDS = 5;
const DEFAULT_PLAYBACK_RATES = [1, 1.5, 2, 4];

export interface VideoPlayerStageProps {
  src: string;
  'aria-label': string;
  poster?: string;
  crossOrigin?: '' | 'anonymous' | 'use-credentials';
  playbackRates?: number[];
  onFailure: (failure: VideoFailure) => void;
}

function subscribeToFullscreen(onChange: () => void) {
  document.addEventListener('fullscreenchange', onChange);
  return () => document.removeEventListener('fullscreenchange', onChange);
}

function isFullscreenEnabled() {
  return typeof document !== 'undefined' && document.fullscreenEnabled === true;
}

function nextPlaybackRate(rates: number[], current: number) {
  return rates[(rates.indexOf(current) + 1) % rates.length] ?? current;
}

function ignorePlayInterruptedByPause() {}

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
}: VideoPlayerStageProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [loading, setLoading] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState<number>();
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [fullscreenEnabled] = useState(isFullscreenEnabled);
  const fullscreen = useSyncExternalStore(
    subscribeToFullscreen,
    () => Boolean(document.fullscreenElement) && document.fullscreenElement === stageRef.current,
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
    setTime(next);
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

  function runShortcut(key: string) {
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
    if (runShortcut(event.key)) event.preventDefault();
  }

  return (
    <div
      ref={stageRef}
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
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onTimeUpdate={event => setTime(event.currentTarget.currentTime)}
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
      <div className="flex items-center gap-2 px-2 py-1.5">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={playLabel}
          tooltip={<ShortcutHint label={playLabel} shortcut="K" />}
          onClick={togglePlay}
        >
          {playing ? <IconPause /> : <IconPlay />}
        </Button>
        <Txt as="span" variant="caption" tone="muted" font="mono" className="shrink-0">
          {formatTimecode(time * 1_000)}
        </Txt>
        <Slider
          aria-label="Seek"
          className="min-w-0 flex-1"
          min={0}
          max={duration}
          step={0.1}
          largeStep={SEEK_STEP_SECONDS}
          value={[Math.min(time, duration ?? 0)]}
          disabled={duration === undefined}
          onValueChange={([next]) => seek(next ?? 0)}
        />
        <Txt as="span" variant="caption" tone="muted" font="mono" className="shrink-0">
          {duration === undefined ? '--:--' : formatTimecode(duration * 1_000)}
        </Txt>
        <Button
          variant="ghost"
          size="sm"
          aria-label={`Playback speed ${rate}×`}
          tooltip="Playback speed"
          className="shrink-0"
          onClick={stepPlaybackRate}
        >
          {`${rate}×`}
        </Button>
        <Button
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
