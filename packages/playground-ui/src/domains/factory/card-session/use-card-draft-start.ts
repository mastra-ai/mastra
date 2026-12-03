import type { WorkItem } from '@mastra/client-js';
import type { CardSessionBinding } from '@mastra/react/hooks/factory';
import { useEffect, useRef, useState } from 'react';

import { itemSessionSpec } from '../card/board-items';
import { useChatModels } from '../session/thread/chat/context/useChatModels';
import { useChatTranscript } from '../session/thread/chat/context/useChatTranscript';
import { useContinueIntoThread } from '../session/thread/chat/context/transcriptKey';
import { startPromptHandoff } from '../session/thread/chat/hooks/useHandoffPrompt';
import { stashHandoffFiles } from '../session/thread/chat/services/handoffFiles';
import type { CardDraftStart } from './card-draft-view';

/** The session a card's draft starts, and the thread its first prompt goes to. */
export interface CardDraftSession {
  sessionId: string;
  threadId: string;
}

export interface CardDraftStartOptions {
  /** Whether the host can start the card's session now, e.g. once it knows the card's repository. */
  ready: boolean;
  /**
   * Creates the card's session, and whatever the host starts with it. Call `created` once the session
   * has an id, before anything that could record it on the card: a start that fails after that still
   * owns the session, so the draft stays to show the failure instead of opening it.
   */
  createSession: (item: WorkItem, created: (session: CardDraftSession) => void) => Promise<CardDraftSession>;
  /**
   * Records the created session on the card: `useBindCardSession` from `@mastra/react`. Hosts whose
   * `createSession` records it already omit the value.
   */
  bindSession?: (binding: CardSessionBinding) => Promise<unknown>;
}

type StartState = {
  itemId: string | undefined;
  status: 'idle' | 'starting' | 'started' | 'failed';
  /** The session this draft's Start created. */
  sessionId?: string;
};

const IDLE: StartState = { itemId: undefined, status: 'idle' };

/**
 * Starts a card's session from its draft, for `CardDraftView`'s `start`. The first prompt shows in the
 * draft's transcript at once; the host's `createSession` creates the session, `bindSession` records it
 * on the card with the card's branch, and the thread opens in place with the prompt handed off to it,
 * sent once. A failed start takes the prompt back off the transcript and throws why. Someone who
 * left the draft while its session started stays where they went.
 */
export function useCardDraftStart(
  item: WorkItem | undefined,
  { ready, createSession, bindSession }: CardDraftStartOptions,
): CardDraftStart {
  const { selection } = useChatModels();
  const { localUser, failLocalUser } = useChatTranscript();
  const continueIntoThread = useContinueIntoThread();
  const [state, setState] = useState(IDLE);
  const shownItemId = useRef<string | undefined>(undefined);
  const itemId = item?.id;
  useEffect(() => {
    shownItemId.current = itemId;
    return () => {
      shownItemId.current = undefined;
    };
  }, [itemId]);
  // Another card's draft starts afresh.
  const current = state.itemId === itemId ? state : IDLE;

  const start: CardDraftStart['start'] = async ({ prompt, files }) => {
    if (!item || !ready) {
      throw new Error('Could not create the session. Reload the page and try again.');
    }
    const startedItem = item;
    const shownMessageId = localUser(prompt, false, files);
    setState({ itemId: startedItem.id, status: 'starting' });
    const created = (session: CardDraftSession) =>
      setState({ itemId: startedItem.id, status: 'starting', sessionId: session.sessionId });
    const session = await createSession(startedItem, created)
      .then(async session => {
        created(session);
        await bindSession?.({
          workItemId: startedItem.id,
          sessionId: session.sessionId,
          threadId: session.threadId,
          branch: itemSessionSpec(startedItem).branch,
        });
        return session;
      })
      .catch((error: unknown) => {
        failLocalUser(shownMessageId);
        setState(previous => ({ ...previous, status: 'failed' }));
        const message = error instanceof Error ? error.message : 'Session creation failed';
        throw new Error(`Could not create the session: ${message}. Try again.`, { cause: error });
      });
    setState({ itemId: startedItem.id, status: 'started', sessionId: session.sessionId });
    if (shownItemId.current !== startedItem.id) return;
    stashHandoffFiles(session.sessionId, files);
    continueIntoThread(
      session,
      startPromptHandoff(session.sessionId, prompt, { shownMessageId, modelSelection: selection }),
    );
  };

  return {
    ready: ready && item !== undefined && (current.status === 'idle' || current.status === 'failed'),
    // A failed start may already have bound the card to its session; the draft stays to show the failure.
    ownsSession: sessionId => current.status === 'starting' || sessionId === current.sessionId,
    start,
  };
}
