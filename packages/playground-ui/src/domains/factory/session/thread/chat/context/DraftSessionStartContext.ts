import { createContext } from 'react';

import type { PendingImage } from './ComposerImagesContext';

export interface DraftSessionStart {
  ready: boolean;
  /** Rejects when the session could not start, once it has shown why in the transcript. */
  start: (draft: { prompt: string; files: PendingImage[] }) => void | Promise<void>;
}

export const DraftSessionStartContext = createContext<DraftSessionStart | undefined>(undefined);
