import { useState } from 'react';
import type { ReactNode } from 'react';

import { ComposerImagesContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/ComposerImagesContext';
import type { PendingImage } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/ComposerImagesContext';

/** Owns composer attachments above the Composer so a failed first-prompt handoff can restore them. */
export function ComposerImagesProvider({ children }: { children: ReactNode }) {
  const [images, setImages] = useState<PendingImage[]>([]);
  return <ComposerImagesContext.Provider value={{ images, setImages }}>{children}</ComposerImagesContext.Provider>;
}
