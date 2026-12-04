import { VideoPlayerMarker } from './video-player-marker';
import { VideoPlayerRoot } from './video-player-root';

export type { VideoPlayerRootProps as VideoPlayerProps } from './video-player-root';

export const VideoPlayer = Object.assign(VideoPlayerRoot, { Marker: VideoPlayerMarker });
