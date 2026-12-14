export type VideoFailure = 'network' | 'decode' | 'unplayable';

const MEDIA_ERR_NETWORK = 2;
const MEDIA_ERR_DECODE = 3;

export function getVideoFailure(code?: number): VideoFailure {
  if (code === MEDIA_ERR_NETWORK) return 'network';
  if (code === MEDIA_ERR_DECODE) return 'decode';
  return 'unplayable';
}

export const failureDescriptions = {
  network: 'The connection dropped while the video loaded. Check your connection, then retry.',
  decode: 'This browser couldn’t decode the video. Retry, or open it in another browser.',
  unplayable: 'The server didn’t return a video this browser can play. Retry, and reload the page if it fails again.',
} satisfies Record<VideoFailure, string>;
