import { useContext } from 'react';

import { ChatTranscriptContext } from '../context/ChatTranscriptContext';

/** Whether nothing but plain notices follows this error card, so its fix still applies to the thread. */
export function useIsLatestFailure(entryId: string): boolean {
  const entries = useContext(ChatTranscriptContext)?.transcript.entries;
  return entries?.findLast(entry => entry.kind !== 'notice' || entry.error !== undefined)?.id === entryId;
}
