import { createContext } from 'react';

import type { PendingImage } from './ComposerImagesContext';

export interface DraftSessionStart {
  ready: boolean;
  /** Rejects with why the session could not start, which the composer shows while it gets the prompt back. */
  start: (draft: { prompt: string; files: PendingImage[] }) => void | Promise<void>;
}

export const DraftSessionStartContext = createContext<DraftSessionStart | undefined>(undefined);
