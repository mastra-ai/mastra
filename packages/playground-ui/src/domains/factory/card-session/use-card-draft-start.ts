import type { WorkItem } from '@mastra/client-js';
import type { CardSessionBinding } from '@mastra/react/hooks/factory';
import { useEffect, useRef, useState } from 'react';

import { itemSessionSpec } from '../card/board-items';
import { useContinueIntoThread } from '../session/thread/chat/context/transcriptKey';
import { useChatModels } from '../session/thread/chat/context/useChatModels';
import { useChatTranscript } from '../session/thread/chat/context/useChatTranscript';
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
  status: 'idle' | 'starting' | 'started' | 'failed';
  /** The sessions this card's starts created. A failed start may already have recorded its session on the card. */
  sessionIds: readonly string[];
};

const IDLE: StartState = { status: 'idle', sessionIds: [] };

/**
 * Starts a card's session from its draft, for `CardDraftView`'s `start`. The first prompt shows in the
 * draft's transcript at once; the host's `createSession` creates the session, `bindSession` records it
 * on the card with the card's branch, and the thread opens in place with the prompt handed off to it,
 * sent once. A failed start takes the prompt back off the transcript and throws why. Someone who
 * left the draft while its session started stays where they went.
 *
 * @deprecated Use `useDraftSessionStart({ card: { item, bindSession }, createSession })`, mounted once per draft
 * under a `QueryClientProvider` and a `SessionHost.draftSessionId`. Removed at the next major.
 */
export function useCardDraftStart(
  item: WorkItem | undefined,
  { ready, createSession, bindSession }: CardDraftStartOptions,
): CardDraftStart {
  const { selection } = useChatModels();
  const { localUser, failLocalUser } = useChatTranscript();
  const continueIntoThread = useContinueIntoThread();
  // Each card's starts keep their own state, so a start that ends after the draft moved to another card
  // leaves that card's start alone.
  const [starts, setStarts] = useState<Readonly<Record<string, StartState>>>({});
  const shownItemId = useRef<string | undefined>(undefined);
  const itemId = item?.id;
  useEffect(() => {
    shownItemId.current = itemId;
    return () => {
      shownItemId.current = undefined;
    };
  }, [itemId]);
  const current = (itemId === undefined ? undefined : starts[itemId]) ?? IDLE;

  const start: CardDraftStart['start'] = async ({ prompt, files }) => {
    if (!item || !ready) {
      throw new Error('Could not create the session. Reload the page and try again.');
    }
    const startedItem = item;
    const settle = (status: StartState['status'], sessionId?: string) =>
      setStarts(all => {
        const { sessionIds } = all[startedItem.id] ?? IDLE;
        const owned =
          sessionId === undefined || sessionIds.includes(sessionId) ? sessionIds : [...sessionIds, sessionId];
        return { ...all, [startedItem.id]: { status, sessionIds: owned } };
      });
    const shownMessageId = localUser(prompt, false, files);
    settle('starting');
    let session: CardDraftSession;
    try {
      session = await createSession(startedItem, created => settle('starting', created.sessionId));
      settle('starting', session.sessionId);
      await bindSession?.({
        workItemId: startedItem.id,
        sessionId: session.sessionId,
        threadId: session.threadId,
        branch: itemSessionSpec(startedItem).branch,
      });
    } catch (error) {
      failLocalUser(shownMessageId);
      settle('failed');
      const message = error instanceof Error ? error.message : 'Session creation failed';
      throw new Error(`Could not create the session: ${message}. Try again.`, { cause: error });
    }
    if (shownItemId.current !== startedItem.id) {
      // Whoever left stays where they went. The card's draft lets go of the session, so coming back to
      // the card opens the thread its start recorded.
      setStarts(all => ({ ...all, [startedItem.id]: IDLE }));
      return;
    }
    settle('started', session.sessionId);
    stashHandoffFiles(session.sessionId, files);
    continueIntoThread(
      session,
      startPromptHandoff(session.sessionId, prompt, { shownMessageId, modelSelection: selection }),
    );
  };

  return {
    ready: ready && item !== undefined && (current.status === 'idle' || current.status === 'failed'),
    // A failed start may already have recorded its session on the card; the draft stays to show the failure.
    ownsSession: sessionId => current.status === 'starting' || current.sessionIds.includes(sessionId),
    start,
  };
}
