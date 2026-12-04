import { createContext } from 'react';

export interface VideoPlayerTimeline {
  duration: number;
  seek: (time: number) => void;
}

export const VideoPlayerTimelineContext = createContext<VideoPlayerTimeline | undefined>(undefined);
