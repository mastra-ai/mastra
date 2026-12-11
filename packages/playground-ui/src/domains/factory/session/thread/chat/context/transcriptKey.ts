import { createContext, useContext, useState } from 'react';

import { opensWithPrompt } from '../services/promptHandoff';
import { useSessionHost } from './SessionHostContext';
import { useSessionNavigate } from './useSessionNavigate';

interface TranscriptIdentity {
  sessionId: string;
  threadId?: string;
}

interface ThreadSession {
  sessionId: string;
  threadId: string;
}

const identityOf = ({ sessionId, threadId }: TranscriptIdentity) => `${sessionId}:${threadId ?? 'draft'}`;

/**
 * Keeps the transcript on screen mounted when a draft opens its thread. A host whose session
 * provider remounts per thread anyway leaves it out, and the thread then opens its own.
 */
export const TranscriptContinuationContext = createContext<((thread: ThreadSession) => void) | undefined>(undefined);

/** Each thread mounts its own transcript, except one its card's draft opened: that one keeps the draft's. */
export function useTranscriptKey(identity: TranscriptIdentity) {
  const [continued, setContinued] = useState<{ identity: string; key: string }>();
  const own = identityOf(identity);
  const key = continued?.identity === own ? continued.key : own;
  return { key, continueInto: (thread: ThreadSession) => setContinued({ identity: identityOf(thread), key }) };
}

const CONTINUES_TRANSCRIPT = 'continuesTranscript';

/**
 * Whether a navigation opens a thread inside the transcript on screen, as a draft does once its
 * card's session starts. The page does not change; `holdsThreadNavigation` says whether the router
 * waits for the thread's reads first.
 */
export function continuesTranscript(state: unknown): boolean {
  return typeof state === 'object' && state !== null && CONTINUES_TRANSCRIPT in state;
}

/** The card whose draft a navigation continues into its thread; undefined for any other navigation. */
export function continuedCardDraftId(state: unknown): string | undefined {
  if (typeof state !== 'object' || state === null || !(CONTINUES_TRANSCRIPT in state)) return undefined;
  const continued = state[CONTINUES_TRANSCRIPT];
  return typeof continued === 'string' ? continued : undefined;
}

/**
 * Whether the router holds a navigation until the thread's reads land: one that continues the
 * transcript without a prompt to hand over, as when a draft opens a card's session someone else
 * started. A first prompt's navigation goes at once, so the message never waits on reads.
 */
export function holdsThreadNavigation(state: unknown): boolean {
  return continuesTranscript(state) && !opensWithPrompt(state);
}

export function useContinueIntoThread() {
  const continueInto = useContext(TranscriptContinuationContext);
  const { links, workItemId } = useSessionHost();
  const navigate = useSessionNavigate();
  return (thread: ThreadSession, state?: object) => {
    // A card's draft names its card, so the thread's frame shows that card until it reads the session's.
    const opened = navigate(links.thread(thread), {
      replace: true,
      state: { ...state, [CONTINUES_TRANSCRIPT]: workItemId ?? true },
    });
    // The transcript moves only into a thread that opens.
    if (opened) continueInto?.(thread);
  };
}
