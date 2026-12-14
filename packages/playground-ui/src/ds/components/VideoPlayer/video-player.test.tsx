// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { VideoPlayer } from './video-player';
import type { VideoPlayerProps } from './video-player';

interface FakeMedia {
  paused: boolean;
  muted: boolean;
  playbackRate: number;
  currentTime: number;
  duration: number;
}

const engines = new WeakMap<HTMLMediaElement, FakeMedia>();

function engine(media: HTMLMediaElement): FakeMedia {
  const existing = engines.get(media);
  if (existing) return existing;
  const created: FakeMedia = { paused: true, muted: false, playbackRate: 1, currentTime: 0, duration: Number.NaN };
  engines.set(media, created);
  return created;
}

function installFakeMediaEngine() {
  const media = HTMLMediaElement.prototype;
  vi.spyOn(media, 'paused', 'get').mockImplementation(function (this: HTMLMediaElement) {
    return engine(this).paused;
  });
  vi.spyOn(media, 'duration', 'get').mockImplementation(function (this: HTMLMediaElement) {
    return engine(this).duration;
  });
  vi.spyOn(media, 'muted', 'get').mockImplementation(function (this: HTMLMediaElement) {
    return engine(this).muted;
  });
  vi.spyOn(media, 'muted', 'set').mockImplementation(function (this: HTMLMediaElement, value: boolean) {
    engine(this).muted = value;
    this.dispatchEvent(new Event('volumechange'));
  });
  vi.spyOn(media, 'playbackRate', 'get').mockImplementation(function (this: HTMLMediaElement) {
    return engine(this).playbackRate;
  });
  vi.spyOn(media, 'playbackRate', 'set').mockImplementation(function (this: HTMLMediaElement, value: number) {
    engine(this).playbackRate = value;
    this.dispatchEvent(new Event('ratechange'));
  });
  vi.spyOn(media, 'currentTime', 'get').mockImplementation(function (this: HTMLMediaElement) {
    return engine(this).currentTime;
  });
  vi.spyOn(media, 'currentTime', 'set').mockImplementation(function (this: HTMLMediaElement, value: number) {
    engine(this).currentTime = value;
    this.dispatchEvent(new Event('timeupdate'));
  });
  vi.spyOn(media, 'play').mockImplementation(function (this: HTMLMediaElement) {
    engine(this).paused = false;
    this.dispatchEvent(new Event('play'));
    return Promise.resolve();
  });
  vi.spyOn(media, 'pause').mockImplementation(function (this: HTMLMediaElement) {
    engine(this).paused = true;
    this.dispatchEvent(new Event('pause'));
  });
}

function mediaError(code: MediaError['code']): MediaError {
  return {
    code,
    message: '',
    MEDIA_ERR_ABORTED: 1,
    MEDIA_ERR_NETWORK: 2,
    MEDIA_ERR_DECODE: 3,
    MEDIA_ERR_SRC_NOT_SUPPORTED: 4,
  };
}

function allowFullscreen() {
  Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: true });
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });
  Object.defineProperty(Element.prototype, 'requestFullscreen', {
    configurable: true,
    value: function (this: Element) {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: this });
      document.dispatchEvent(new Event('fullscreenchange'));
      return Promise.resolve();
    },
  });
  Object.defineProperty(document, 'exitFullscreen', {
    configurable: true,
    value: () => {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });
      document.dispatchEvent(new Event('fullscreenchange'));
      return Promise.resolve();
    },
  });
}

function removeFullscreen() {
  Reflect.deleteProperty(document, 'fullscreenEnabled');
  Reflect.deleteProperty(document, 'fullscreenElement');
  Reflect.deleteProperty(document, 'exitFullscreen');
  Reflect.deleteProperty(Element.prototype, 'requestFullscreen');
}

function renderPlayer(props: Partial<VideoPlayerProps> = {}) {
  const user = userEvent.setup();
  const view = render(<VideoPlayer src="/recording.mp4" aria-label="Session recording" {...props} />);
  return { user, ...view };
}

function getVideo() {
  const video = document.querySelector('video');
  if (!video) throw new Error('Expected the player to render a video');
  return video;
}

function loadVideo(seconds: number) {
  const video = getVideo();
  engine(video).duration = seconds;
  fireEvent.durationChange(video);
  fireEvent.loadedMetadata(video);
}

function failVideo(code: MediaError['code']) {
  const video = getVideo();
  Object.defineProperty(video, 'error', { configurable: true, value: mediaError(code) });
  fireEvent.error(video);
}

function getFailedState() {
  const failed = document.querySelector<HTMLElement>('[data-state="failed"]');
  if (!failed) throw new Error('Expected the player to show its error state');
  return failed;
}

function getPlayer() {
  return screen.getByRole('group', { name: 'Session recording' });
}

function installPointerCapture() {
  Object.assign(Element.prototype, {
    setPointerCapture() {},
    releasePointerCapture() {},
    hasPointerCapture: () => false,
  });
}

beforeEach(() => {
  installFakeMediaEngine();
  installPointerCapture();
});

afterEach(() => {
  vi.restoreAllMocks();
  removeFullscreen();
});

describe('VideoPlayer', () => {
  describe('when the video is still loading', () => {
    it('shows a loading spinner', () => {
      renderPlayer();

      expect(screen.getByRole('status', { name: 'Loading video' })).toBeTruthy();
    });

    it('shows the length as unknown', () => {
      renderPlayer();

      expect(screen.getByText('--:--')).toBeTruthy();
    });

    it('disables the scrubber', () => {
      renderPlayer();

      expect(screen.getByLabelText('Seek')).toHaveProperty('disabled', true);
    });
  });

  describe('when the video knows its length', () => {
    it('hides the loading spinner', () => {
      renderPlayer();
      loadVideo(125);

      expect(screen.queryByRole('status', { name: 'Loading video' })).toBeNull();
    });

    it('shows the length', () => {
      renderPlayer();
      loadVideo(125);

      expect(screen.getByText('2:05')).toBeTruthy();
    });
  });

  describe('when the play button is pressed', () => {
    it('plays the video', async () => {
      const { user } = renderPlayer();
      loadVideo(60);

      await user.click(screen.getByRole('button', { name: 'Play' }));

      expect(getVideo().paused).toBe(false);
    });

    it('turns into a pause button', async () => {
      const { user } = renderPlayer();
      loadVideo(60);

      await user.click(screen.getByRole('button', { name: 'Play' }));

      expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy();
    });
  });

  describe('when the video itself is clicked', () => {
    it('plays the video', async () => {
      const { user } = renderPlayer();
      loadVideo(60);

      await user.click(getVideo());

      expect(getVideo().paused).toBe(false);
    });
  });

  describe('when the player has focus', () => {
    it('plays and pauses with Space', async () => {
      const { user } = renderPlayer();
      loadVideo(60);
      getPlayer().focus();

      await user.keyboard(' ');
      expect(getVideo().paused).toBe(false);

      await user.keyboard(' ');
      expect(getVideo().paused).toBe(true);
    });

    it('plays with K', async () => {
      const { user } = renderPlayer();
      loadVideo(60);
      getPlayer().focus();

      await user.keyboard('k');

      expect(getVideo().paused).toBe(false);
    });

    it('seeks forward five seconds with the right arrow, stopping at the end', async () => {
      const { user } = renderPlayer();
      loadVideo(8);
      getPlayer().focus();

      await user.keyboard('{ArrowRight}');
      expect(getVideo().currentTime).toBe(5);

      await user.keyboard('{ArrowRight}');
      expect(getVideo().currentTime).toBe(8);
    });

    it('seeks back five seconds with the left arrow, stopping at the start', async () => {
      const { user } = renderPlayer();
      loadVideo(8);
      getPlayer().focus();
      await user.keyboard('{ArrowRight}{ArrowRight}');

      await user.keyboard('{ArrowLeft}');
      expect(getVideo().currentTime).toBe(3);

      await user.keyboard('{ArrowLeft}');
      expect(getVideo().currentTime).toBe(0);
    });

    it('shows the new position after a seek', async () => {
      const { user } = renderPlayer();
      loadVideo(8);
      getPlayer().focus();

      await user.keyboard('{ArrowRight}{ArrowRight}');

      expect(screen.getAllByText('0:08')).toHaveLength(2);
    });

    it('mutes with M', async () => {
      const { user } = renderPlayer();
      loadVideo(60);
      getPlayer().focus();

      await user.keyboard('m');

      expect(getVideo().muted).toBe(true);
    });

    it('leaves a key with a modifier to the browser', async () => {
      const { user } = renderPlayer();
      loadVideo(60);
      getPlayer().focus();

      await user.keyboard('{Meta>}k{/Meta}');

      expect(getVideo().paused).toBe(true);
    });
  });

  describe('when a key lands on one of the player’s own buttons', () => {
    it('presses that button instead of playing', async () => {
      const { user } = renderPlayer();
      loadVideo(60);
      screen.getByRole('button', { name: 'Mute' }).focus();

      await user.keyboard(' ');

      expect(getVideo().paused).toBe(true);
      expect(getVideo().muted).toBe(true);
    });
  });

  describe('when the scrubber moves', () => {
    it('reads the position against the length', async () => {
      const { user } = renderPlayer();
      loadVideo(8);
      getPlayer().focus();

      await user.keyboard('{ArrowRight}');

      expect(screen.getByLabelText('Seek').getAttribute('aria-valuetext')).toBe('0:05 of 0:08');
    });
  });

  describe('when the caller marks moments on the timeline', () => {
    function renderWithMarkers() {
      const view = renderPlayer({
        children: (
          <>
            <VideoPlayer.Marker time={12}>Clicked Deploy</VideoPlayer.Marker>
            <VideoPlayer.Marker time={40} tone="destructive">
              Console error
            </VideoPlayer.Marker>
          </>
        ),
      });
      loadVideo(60);
      return view;
    }

    it('names each marker with its label and time', () => {
      renderWithMarkers();

      expect(screen.getByRole('button', { name: 'Console error, 0:40' })).toBeTruthy();
    });

    it('leaves markers out until the video knows its length', () => {
      renderPlayer({ children: <VideoPlayer.Marker time={12}>Clicked Deploy</VideoPlayer.Marker> });

      expect(screen.queryByRole('button', { name: 'Clicked Deploy, 0:12' })).toBeNull();
    });

    it('leaves out a marker outside the video', () => {
      renderPlayer({
        children: (
          <>
            <VideoPlayer.Marker time={-1}>Before the start</VideoPlayer.Marker>
            <VideoPlayer.Marker time={90}>After the end</VideoPlayer.Marker>
            <VideoPlayer.Marker time={Number.NaN}>No time</VideoPlayer.Marker>
          </>
        ),
      });
      loadVideo(60);

      expect(screen.queryAllByRole('button', { name: /Before the start|After the end|No time/ })).toHaveLength(0);
    });

    it('seeks to a marker when it is clicked', async () => {
      const { user } = renderWithMarkers();

      await user.click(screen.getByRole('button', { name: 'Console error, 0:40' }));

      expect(getVideo().currentTime).toBe(40);
    });

    it('jumps to the next marker with Shift and the right arrow', async () => {
      const { user } = renderWithMarkers();
      getPlayer().focus();

      await user.keyboard('{Shift>}{ArrowRight}{/Shift}');
      expect(getVideo().currentTime).toBe(12);

      await user.keyboard('{Shift>}{ArrowRight}{/Shift}');
      expect(getVideo().currentTime).toBe(40);
    });

    it('jumps to the previous marker with Shift and the left arrow', async () => {
      const { user } = renderWithMarkers();
      getPlayer().focus();
      await user.keyboard('{Shift>}{ArrowRight}{ArrowRight}{/Shift}');

      await user.keyboard('{Shift>}{ArrowLeft}{/Shift}');

      expect(getVideo().currentTime).toBe(12);
    });

    it('reaches a marker from the keyboard and seeks to it with Enter', async () => {
      const { user } = renderWithMarkers();
      const marker = screen.getByRole('button', { name: 'Console error, 0:40' });

      marker.focus();
      expect(document.activeElement).toBe(marker);
      await user.keyboard('{Enter}');

      expect(getVideo().currentTime).toBe(40);
    });

    it('visits closely spaced markers one at a time with Shift and the arrows', async () => {
      const { user } = renderPlayer({
        children: (
          <>
            <VideoPlayer.Marker time={12}>Clicked Deploy</VideoPlayer.Marker>
            <VideoPlayer.Marker time={12.2}>Request sent</VideoPlayer.Marker>
            <VideoPlayer.Marker time={12.2}>Same moment</VideoPlayer.Marker>
            <VideoPlayer.Marker time={12.4}>Console error</VideoPlayer.Marker>
          </>
        ),
      });
      loadVideo(60);
      getPlayer().focus();

      await user.keyboard('{Shift>}{ArrowRight}{/Shift}');
      expect(getVideo().currentTime).toBe(12);
      await user.keyboard('{Shift>}{ArrowRight}{/Shift}');
      expect(getVideo().currentTime).toBe(12.2);
      await user.keyboard('{Shift>}{ArrowRight}{/Shift}');
      expect(getVideo().currentTime).toBe(12.4);
      await user.keyboard('{Shift>}{ArrowLeft}{/Shift}');
      expect(getVideo().currentTime).toBe(12.2);
    });

    it('visits markers 5 ms apart one at a time with Shift and the arrows', async () => {
      const { user } = renderPlayer({
        children: (
          <>
            <VideoPlayer.Marker time={12}>Clicked Deploy</VideoPlayer.Marker>
            <VideoPlayer.Marker time={12.005}>Request sent</VideoPlayer.Marker>
            <VideoPlayer.Marker time={12.005}>Same moment</VideoPlayer.Marker>
            <VideoPlayer.Marker time={12.01}>Console error</VideoPlayer.Marker>
          </>
        ),
      });
      loadVideo(60);
      getPlayer().focus();

      await user.keyboard('{Shift>}{ArrowRight}{/Shift}');
      expect(getVideo().currentTime).toBe(12);
      await user.keyboard('{Shift>}{ArrowRight}{/Shift}');
      expect(getVideo().currentTime).toBe(12.005);
      await user.keyboard('{Shift>}{ArrowRight}{/Shift}');
      expect(getVideo().currentTime).toBe(12.01);
      await user.keyboard('{Shift>}{ArrowLeft}{/Shift}');
      expect(getVideo().currentTime).toBe(12.005);
      await user.keyboard('{Shift>}{ArrowLeft}{/Shift}');
      expect(getVideo().currentTime).toBe(12);
    });

    it('moves on from a marker when the browser reports the position on a coarse clock', async () => {
      // Firefox reports currentTime rounded down to a 2 ms clock, so 12.005 reads back as 12.004.
      vi.spyOn(HTMLMediaElement.prototype, 'currentTime', 'get').mockImplementation(function (this: HTMLMediaElement) {
        return Math.floor(engine(this).currentTime * 500) / 500;
      });
      const { user } = renderPlayer({
        children: (
          <>
            <VideoPlayer.Marker time={12.005}>Request sent</VideoPlayer.Marker>
            <VideoPlayer.Marker time={12.01}>Console error</VideoPlayer.Marker>
          </>
        ),
      });
      loadVideo(60);
      getPlayer().focus();

      await user.keyboard('{Shift>}{ArrowRight}{/Shift}');
      fireEvent.timeUpdate(getVideo());
      expect(engine(getVideo()).currentTime).toBe(12.005);
      await user.keyboard('{Shift>}{ArrowRight}{/Shift}');
      fireEvent.timeUpdate(getVideo());
      expect(engine(getVideo()).currentTime).toBe(12.01);
      await user.keyboard('{Shift>}{ArrowLeft}{/Shift}');
      fireEvent.timeUpdate(getVideo());
      expect(engine(getVideo()).currentTime).toBe(12.005);
    });

    it('jumps back to the marker it played on from after playing past it', async () => {
      const { user } = renderWithMarkers();
      getPlayer().focus();

      await user.keyboard('{Shift>}{ArrowRight}{/Shift}');
      await user.keyboard('k');
      engine(getVideo()).currentTime = 20;
      fireEvent.timeUpdate(getVideo());
      await user.keyboard('k');
      await user.keyboard('{Shift>}{ArrowLeft}{/Shift}');

      expect(getVideo().currentTime).toBe(12);
    });

    it('jumps back to a marker it sought to during playback after playing past it', async () => {
      const { user } = renderWithMarkers();
      getPlayer().focus();

      await user.keyboard('k');
      await user.keyboard('{Shift>}{ArrowRight}{/Shift}');
      engine(getVideo()).currentTime = 20;
      fireEvent.timeUpdate(getVideo());
      await user.keyboard('k');
      await user.keyboard('{Shift>}{ArrowLeft}{/Shift}');

      expect(getVideo().currentTime).toBe(12);
    });

    it('stays put when there is no marker in that direction', async () => {
      const { user } = renderWithMarkers();
      getPlayer().focus();

      await user.keyboard('{Shift>}{ArrowLeft}{/Shift}');

      expect(getVideo().currentTime).toBe(0);
    });
  });

  describe('when the speed button is pressed', () => {
    it('steps through the speeds and back to the first', async () => {
      const { user } = renderPlayer({ playbackRates: [1, 2] });
      loadVideo(60);

      await user.click(screen.getByRole('button', { name: 'Playback speed 1×' }));
      expect(getVideo().playbackRate).toBe(2);

      await user.click(screen.getByRole('button', { name: 'Playback speed 2×' }));
      expect(getVideo().playbackRate).toBe(1);
    });
  });

  describe('when the mute button is pressed', () => {
    it('mutes, then unmutes', async () => {
      const { user } = renderPlayer();
      loadVideo(60);

      await user.click(screen.getByRole('button', { name: 'Mute' }));
      expect(getVideo().muted).toBe(true);

      await user.click(screen.getByRole('button', { name: 'Unmute' }));
      expect(getVideo().muted).toBe(false);
    });
  });

  describe('when the browser allows full screen', () => {
    it('puts the player in full screen with F', async () => {
      allowFullscreen();
      const { user } = renderPlayer();
      loadVideo(60);
      getPlayer().focus();

      await user.keyboard('f');

      expect(document.fullscreenElement).toBe(getPlayer());
      expect(screen.getByRole('button', { name: 'Exit full screen' })).toBeTruthy();
    });

    it('puts the player itself in full screen while the page around it is', async () => {
      allowFullscreen();
      const { user } = renderPlayer();
      document.body.requestFullscreen();
      loadVideo(60);

      await user.click(screen.getByRole('button', { name: 'Full screen' }));

      expect(document.fullscreenElement).toBe(getPlayer());
    });
  });

  describe('when the browser has no full screen', () => {
    it('leaves out the full screen button', () => {
      renderPlayer();

      expect(screen.queryByRole('button', { name: 'Full screen' })).toBeNull();
    });
  });

  describe('when the connection drops while the video loads', () => {
    it('says what failed and how to fix it', () => {
      renderPlayer();

      failVideo(2);

      expect(screen.getByRole('heading', { name: 'Couldn’t load the video' })).toBeTruthy();
      expect(within(getFailedState()).getByText(/connection dropped/)).toBeTruthy();
    });
  });

  describe('when the server sends something the browser can’t play', () => {
    it('says the video is unplayable', () => {
      renderPlayer();

      failVideo(4);

      expect(within(getFailedState()).getByText(/didn’t return a video this browser can play/)).toBeTruthy();
    });
  });

  describe('when Retry is pressed after a failure', () => {
    it('loads the video again', async () => {
      const { user } = renderPlayer();
      failVideo(4);

      await user.click(screen.getByRole('button', { name: 'Retry' }));

      expect(getVideo().getAttribute('src')).toBe('/recording.mp4');
      expect(screen.getByRole('status', { name: 'Loading video' })).toBeTruthy();
    });

    it('starts the new video unmuted at normal speed, as the controls say', async () => {
      const { user } = renderPlayer({ playbackRates: [1, 2] });
      loadVideo(60);
      await user.click(screen.getByRole('button', { name: 'Mute' }));
      await user.click(screen.getByRole('button', { name: 'Playback speed 1×' }));
      failVideo(2);

      await user.click(screen.getByRole('button', { name: 'Retry' }));

      expect(getVideo().muted).toBe(false);
      expect(getVideo().playbackRate).toBe(1);
      expect(screen.getByRole('button', { name: 'Mute' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Playback speed 1×' })).toBeTruthy();
    });
  });

  describe('when the video fails', () => {
    it('announces the failure and keeps Retry visible', () => {
      renderPlayer();
      const announcer = document.querySelector('[aria-live="assertive"]');
      expect(announcer?.textContent).toBe('');

      failVideo(2);

      expect(document.querySelector('[aria-live="assertive"]')).toBe(announcer);
      expect(announcer?.textContent).toMatch(/^Couldn’t load the video\. The connection dropped/);
      expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    });
  });

  describe('when the player sits inside a form', () => {
    it('never submits the form from its own buttons', async () => {
      allowFullscreen();
      const onSubmit = vi.fn((event: Event) => event.preventDefault());
      const user = userEvent.setup();
      const { container } = render(
        <form onSubmit={event => onSubmit(event.nativeEvent)}>
          <VideoPlayer src="/recording.mp4" aria-label="Session recording">
            <VideoPlayer.Marker time={12}>Clicked Deploy</VideoPlayer.Marker>
          </VideoPlayer>
        </form>,
      );
      loadVideo(60);

      for (const name of ['Play', 'Playback speed 1×', 'Mute', 'Full screen', 'Clicked Deploy, 0:12']) {
        await user.click(within(container).getByRole('button', { name }));
      }
      failVideo(2);
      await user.click(within(container).getByRole('button', { name: 'Retry' }));

      expect(onSubmit).not.toHaveBeenCalled();
    });
  });

  describe('when the page is rendered on the server', () => {
    it('hydrates without a mismatch, then offers full screen where the browser allows it', async () => {
      const container = document.createElement('div');
      document.body.append(container);
      const player = <VideoPlayer src="/recording.mp4" aria-label="Session recording" />;
      container.innerHTML = renderToString(player);
      expect(within(container).queryByRole('button', { name: 'Full screen' })).toBeNull();

      allowFullscreen();
      const recoverableErrors: unknown[] = [];
      const root = await act(async () =>
        hydrateRoot(container, player, { onRecoverableError: error => recoverableErrors.push(error) }),
      );

      try {
        expect(recoverableErrors).toEqual([]);
        expect(within(container).getByRole('button', { name: 'Full screen' })).toBeTruthy();
      } finally {
        act(() => root.unmount());
        container.remove();
      }
    });
  });

  describe('when the caller passes a new source after a failure', () => {
    it('loads the new video in place of the error', () => {
      const { rerender } = renderPlayer();
      failVideo(4);

      rerender(<VideoPlayer src="/other.mp4" aria-label="Session recording" />);

      expect(screen.queryByRole('heading', { name: 'Couldn’t load the video' })).toBeNull();
      expect(getVideo().getAttribute('src')).toBe('/other.mp4');
      expect(screen.getByRole('status', { name: 'Loading video' })).toBeTruthy();
    });
  });

  describe('when the caller draws the error state', () => {
    it('shows it in place of the default', () => {
      renderPlayer({ renderError: () => <p>Recording expired</p> });

      failVideo(4);

      expect(screen.getByText('Recording expired')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    });

    it('hands it a retry that loads the video again', async () => {
      const { user } = renderPlayer({
        renderError: retry => (
          <button type="button" onClick={retry}>
            Reload recording
          </button>
        ),
      });
      failVideo(4);

      await user.click(screen.getByRole('button', { name: 'Reload recording' }));

      expect(getVideo().getAttribute('src')).toBe('/recording.mp4');
    });
  });
});
