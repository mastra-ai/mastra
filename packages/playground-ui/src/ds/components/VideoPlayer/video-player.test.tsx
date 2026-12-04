// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { VideoPlayer } from './video-player';
import { formatVideoTime } from './video-time';

// jsdom has no media playback: stand in for the bits the player drives.
let paused = true;
const play = vi.fn(async function (this: HTMLMediaElement) {
  paused = false;
  this.dispatchEvent(new Event('play'));
});
const pause = vi.fn(function (this: HTMLMediaElement) {
  paused = true;
  this.dispatchEvent(new Event('pause'));
});

beforeEach(() => {
  paused = true;
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(play);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(pause);
  vi.spyOn(HTMLMediaElement.prototype, 'paused', 'get').mockImplementation(() => paused);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function video() {
  return screen.getByLabelText('Session recording', { selector: 'video' }) as HTMLVideoElement;
}

function loadMetadata(seconds: number) {
  Object.defineProperty(video(), 'duration', { configurable: true, value: seconds });
  fireEvent.durationChange(video());
  fireEvent.loadedMetadata(video());
}

describe('formatVideoTime', () => {
  it('reads minutes and seconds, and hours from an hour up', () => {
    expect(formatVideoTime(0)).toBe('0:00');
    expect(formatVideoTime(65.9)).toBe('1:05');
    expect(formatVideoTime(3_725)).toBe('1:02:05');
  });
});

describe('VideoPlayer', () => {
  it('shows a spinner until the video knows its length, then the length', () => {
    render(<VideoPlayer src="/rec.mp4" aria-label="Session recording" />);

    expect(screen.getByLabelText('Loading video')).toBeTruthy();
    expect(screen.getByText('--:--')).toBeTruthy();

    loadMetadata(125);

    expect(screen.queryByLabelText('Loading video')).toBeNull();
    expect(screen.getByText('2:05')).toBeTruthy();
  });

  it('plays and pauses from the button and from the keyboard', () => {
    render(<VideoPlayer src="/rec.mp4" aria-label="Session recording" />);
    loadMetadata(60);

    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(play).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy();

    fireEvent.keyDown(screen.getByRole('group', { name: 'Session recording' }), { key: ' ' });
    expect(pause).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy();
  });

  it('seeks with the arrow keys within the video', () => {
    render(<VideoPlayer src="/rec.mp4" aria-label="Session recording" />);
    loadMetadata(8);
    const root = screen.getByRole('group', { name: 'Session recording' });

    fireEvent.keyDown(root, { key: 'ArrowRight' });
    expect(video().currentTime).toBe(5);
    fireEvent.keyDown(root, { key: 'ArrowRight' });
    expect(video().currentTime).toBe(8);
    expect(screen.getAllByText('0:08')).toHaveLength(2);
  });

  it('leaves keys alone that land on its own controls', () => {
    render(<VideoPlayer src="/rec.mp4" aria-label="Session recording" />);
    loadMetadata(60);

    fireEvent.keyDown(screen.getByRole('button', { name: 'Mute' }), { key: 'k' });

    expect(play).not.toHaveBeenCalled();
  });

  it('steps through the playback speeds and back to the first', () => {
    render(<VideoPlayer src="/rec.mp4" aria-label="Session recording" playbackRates={[1, 2]} />);
    loadMetadata(60);

    fireEvent.click(screen.getByRole('button', { name: 'Playback speed 1×' }));
    expect(video().playbackRate).toBe(2);
    fireEvent.rateChange(video());
    fireEvent.click(screen.getByRole('button', { name: 'Playback speed 2×' }));
    expect(video().playbackRate).toBe(1);
  });

  it('mutes and unmutes', () => {
    render(<VideoPlayer src="/rec.mp4" aria-label="Session recording" />);

    fireEvent.click(screen.getByRole('button', { name: 'Mute' }));
    expect(video().muted).toBe(true);
    fireEvent.volumeChange(video());
    expect(screen.getByRole('button', { name: 'Unmute' })).toBeTruthy();
  });

  it('shows an error with a retry that loads the video again', () => {
    render(<VideoPlayer src="/rec.mp4" aria-label="Session recording" />);
    fireEvent.error(video());

    expect(screen.getByRole('heading', { name: "Couldn't load the video" })).toBeTruthy();
    expect(screen.queryByLabelText('Session recording', { selector: 'video' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(video().getAttribute('src')).toBe('/rec.mp4');
    expect(screen.getByLabelText('Loading video')).toBeTruthy();
  });

  it('lets the caller draw the error state', () => {
    render(
      <VideoPlayer
        src="/rec.mp4"
        aria-label="Session recording"
        renderError={retry => (
          <button type="button" onClick={retry}>
            Reload recording
          </button>
        )}
      />,
    );
    fireEvent.error(video());

    fireEvent.click(screen.getByRole('button', { name: 'Reload recording' }));
    expect(video()).toBeTruthy();
  });
});
