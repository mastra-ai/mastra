import type { WorkItem } from '@mastra/client-js';
import type { CardSessionBinding } from '@mastra/react/hooks/factory';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';

import { itemSessionSpec } from '../../../../card/board-items';
import type { CardDraftStart } from '../../../../card-session/card-draft-view';
import type { CardDraftSession } from '../../../../card-session/use-card-draft-start';
import { useSessionHost } from '../context/SessionHostContext';
import { useContinueIntoThread } from '../context/transcriptKey';
import { useChatModels } from '../context/useChatModels';
import { useChatTranscript } from '../context/useChatTranscript';
import { useSessionNavigate } from '../context/useSessionNavigate';
import { draftSessionStartKey, DraftStartFailure, takeFailedDraftStart } from '../services/draftSessionStarts';
import type { DraftFirstPrompt } from '../services/draftSessionStarts';
import { stashHandoffFiles } from '../services/handoffFiles';
import { startPromptHandoff } from './useHandoffPrompt';

export interface DraftSessionStartOptions {
  /** Whether the host can create the session now, e.g. once it knows the repository. */
  ready: boolean;
  /**
   * Creates the draft's session and returns its ids. It gets the draft's id to create the session under,
   * where the host's server takes one, and the first prompt, e.g. for its title. Call `created` once the
   * session has an id, before anything that could record it on a card: a start that fails after that
   * still owns the session, so the draft stays to show the failure instead of opening it.
   */
  createSession(draft: {
    draftId: string;
    prompt: string;
    created(session: CardDraftSession): void;
  }): Promise<CardDraftSession>;
  /** The card the draft starts a session for: its thread continues the draft's transcript. */
  card?: {
    item: WorkItem;
    /** Records the created session on the card: `useBindCardSession` from `@mastra/react`. Omitted when `createSession` records it. */
    bindSession?(binding: CardSessionBinding): Promise<unknown>;
  };
}

/**
 * Starts a draft's session from its first prompt, for `SessionView`'s `start`. The prompt shows in the
 * draft's transcript at once; the host's `createSession` creates the session, a card's `bindSession`
 * records it on the card, and the thread opens in place with the prompt handed off to it, sent once.
 * A failed start takes the prompt back off the transcript and rejects with why, which the composer
 * shows while it gets the prompt back. Someone who left the draft while its session started stays
 * where they went, and the thread sends the prompt once when they open it in this tab. A host's draft
 * route returning to the draft mid-start waits for it with `awaitDraftSessionStart`; a start that failed
 * meanwhile can be recovered with `takeFailedDraftStart`.
 *
 * Mount it once per draft, keyed by the draft's id: one mount's starts open one draft's thread.
 */
export function useDraftSessionStart({ ready, createSession, card }: DraftSessionStartOptions): CardDraftStart {
  const { draftSessionId, links, isNavigatingAway } = useSessionHost();
  const navigate = useSessionNavigate();
  const { selection } = useChatModels();
  const { localUser, failLocalUser } = useChatTranscript();
  const continueIntoThread = useContinueIntoThread();
  // A failed start may already have recorded its session on the card; the draft stays to show the failure.
  const [ownedSessionIds, setOwnedSessionIds] = useState<readonly string[]>([]);
  const own = (sessionId: string) =>
    setOwnedSessionIds(owned => (owned.includes(sessionId) ? owned : [...owned, sessionId]));

  async function createDraftSession(draft: DraftFirstPrompt, draftId: string) {
    const session = await createSession({ draftId, prompt: draft.prompt, created: created => own(created.sessionId) });
    own(session.sessionId);
    if (card) {
      await card.bindSession?.({
        workItemId: card.item.id,
        sessionId: session.sessionId,
        threadId: session.threadId,
        branch: itemSessionSpec(card.item).branch,
      });
    }
    return session;
  }

  async function startSession({
    draftId,
    draft,
    shownMessageId,
  }: {
    draftId: string;
    draft: DraftFirstPrompt;
    shownMessageId: string;
  }) {
    try {
      const session = await createDraftSession(draft, draftId);
      // A thread opened after the draft unmounts still needs the original prompt in this tab.
      stashHandoffFiles(session.sessionId, draft.files);
      const handoff = startPromptHandoff(session.sessionId, draft.prompt, {
        shownMessageId,
        modelSelection: draft.modelSelection,
      });
      return { session, handoff };
    } catch (cause) {
      throw new DraftStartFailure(draft, cause);
    }
  }

  const creation = useMutation({
    mutationKey: draftSessionId === undefined ? undefined : draftSessionStartKey(draftSessionId),
    mutationFn: startSession,
  });

  const start: CardDraftStart['start'] = async ({ prompt, files }) => {
    if (!draftSessionId || !ready) throw new Error('Could not create the session. Reload the page and try again.');
    const draft = { prompt, files, modelSelection: selection };
    const shownMessageId = localUser(prompt, false, files);
    try {
      // Whoever left stays where they went: `mutateAsync`'s own callbacks don't run once this draft unmounts
      // (TanStack Query guides/mutations, "Mutation Side Effects"; `@tanstack/query-core` 5.96.2
      // `MutationObserver` calls them only `if (this.#mutateOptions && this.hasListeners())`), and while the
      // draft is still on screen, `useSessionNavigate` skips opening the thread once they are headed elsewhere.
      await creation.mutateAsync(
        { draftId: draftSessionId, draft, shownMessageId },
        {
          onSuccess: ({ session, handoff }) => {
            if (card) continueIntoThread(session, handoff);
            else navigate(links.userThread(session.threadId), { replace: true, state: handoff });
          },
          // A slow destination keeps the departing composer mounted. Leave the failure for Back.
          onError: (_error, { draftId }, _result, { client }) => {
            if (!isNavigatingAway?.()) takeFailedDraftStart(client, draftId);
          },
        },
      );
    } catch (error) {
      failLocalUser(shownMessageId);
      throw error;
    }
  };

  return {
    ready: ready && draftSessionId !== undefined && !creation.isPending && !creation.isSuccess,
    ownsSession: sessionId => creation.isPending || ownedSessionIds.includes(sessionId),
    start,
  };
}
