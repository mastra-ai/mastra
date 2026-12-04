export type VideoFailure = 'network' | 'decode' | 'unplayable';

const MEDIA_ERR_NETWORK = 2;
const MEDIA_ERR_DECODE = 3;

export function getVideoFailure(code?: number): VideoFailure {
  if (code === MEDIA_ERR_NETWORK) return 'network';
  if (code === MEDIA_ERR_DECODE) return 'decode';
  return 'unplayable';
}
