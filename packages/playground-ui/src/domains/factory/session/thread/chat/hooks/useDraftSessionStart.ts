import type { WorkItem } from '@mastra/client-js';
import type { CardSessionBinding } from '@mastra/react/hooks/factory';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';

import { itemSessionSpec } from '../../../../card/board-items';
import type { CardDraftStart } from '../../../../card-session/card-draft-view';
import type { CardDraftSession } from '../../../../card-session/use-card-draft-start';
import type { PendingImage } from '../context/ComposerImagesContext';
import { useSessionHost } from '../context/SessionHostContext';
import { useContinueIntoThread } from '../context/transcriptKey';
import { useChatModels } from '../context/useChatModels';
import { useChatTranscript } from '../context/useChatTranscript';
import { stashHandoffFiles } from '../services/handoffFiles';
import { startPromptHandoff } from './useHandoffPrompt';

export interface DraftSessionStartOptions {
  /** Whether the host can create the session now, e.g. once it knows the repository. */
  ready: boolean;
  /**
   * Creates the session under the draft's id, which the server takes as the session's, so a retried
   * create returns the same session. Call `created` once the session has an id, before anything that
   * could record it on a card: a start that fails after that still owns the session, so the draft
   * stays to show the failure instead of opening it.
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

interface FirstPrompt {
  draftId: string;
  prompt: string;
  files: PendingImage[];
  shownMessageId: string;
}

/**
 * Starts a draft's session from its first prompt, for `SessionView`'s `start`. The prompt shows in the
 * draft's transcript at once; the host's `createSession` creates the session, a card's `bindSession`
 * records it on the card, and the thread opens in place with the prompt handed off to it, sent once.
 * A failed start takes the prompt back off the transcript, shows why, and rejects so the composer gets the
 * prompt back; the next start takes that notice back. Someone who left the draft
 * while its session started stays where they went, and gets the prompt back when they open the thread.
 *
 * Mount it once per draft, keyed by the draft's id: one mount's starts open one draft's thread.
 */
export function useDraftSessionStart({ ready, createSession, card }: DraftSessionStartOptions): CardDraftStart {
  const { draftSessionId, navigate, links } = useSessionHost();
  const { selection } = useChatModels();
  const { localUser, failLocalUser, pushNotice, dismissNotice } = useChatTranscript();
  const continueIntoThread = useContinueIntoThread();
  // A failed start may already have recorded its session on the card; the draft stays to show the failure.
  const [ownedSessionIds, setOwnedSessionIds] = useState<readonly string[]>([]);
  const own = (sessionId: string) =>
    setOwnedSessionIds(owned => (owned.includes(sessionId) ? owned : [...owned, sessionId]));

  const creation = useMutation({
    mutationFn: async ({ draftId, prompt, files, shownMessageId }: FirstPrompt) => {
      const session = await createSession({ draftId, prompt, created: created => own(created.sessionId) });
      own(session.sessionId);
      if (card) {
        await card.bindSession?.({
          workItemId: card.item.id,
          sessionId: session.sessionId,
          threadId: session.threadId,
          branch: itemSessionSpec(card.item).branch,
        });
      }
      // Handed off even when the draft is gone, so opening the thread later gives the prompt back.
      stashHandoffFiles(session.sessionId, files);
      return {
        session,
        handoff: startPromptHandoff(session.sessionId, prompt, { shownMessageId, modelSelection: selection }),
      };
    },
  });

  // One notice per draft: a failed start's notice belongs to that attempt, so the next one takes it back
  // instead of leaving it to read the run that start sends as failed.
  const failureNoticeId = `draft-start-failed:${draftSessionId}`;
  const fail = (message: string, cause?: unknown): never => {
    pushNotice(message, 'error', failureNoticeId);
    throw new Error(message, { cause });
  };

  const start: CardDraftStart['start'] = async ({ prompt, files }) => {
    dismissNotice?.(failureNoticeId);
    if (!draftSessionId || !ready) return fail('Could not create the session. Reload the page and try again.');
    const shownMessageId = localUser(prompt, false, files);
    try {
      // `mutateAsync`'s own callbacks don't run once this draft unmounts, so whoever left stays where they
      // went: TanStack Query guides/mutations, "Mutation Side Effects"; `@tanstack/query-core` 5.96.2
      // `MutationObserver` calls them only `if (this.#mutateOptions && this.hasListeners())`.
      await creation.mutateAsync(
        { draftId: draftSessionId, prompt, files, shownMessageId },
        {
          onSuccess: ({ session, handoff }) => {
            if (card) continueIntoThread(session, handoff);
            else navigate(links.userThread(session.threadId), { replace: true, state: handoff });
          },
        },
      );
    } catch (error) {
      failLocalUser(shownMessageId);
      const message = error instanceof Error ? error.message : 'Session creation failed';
      fail(`Could not create the session: ${message}. Try again.`, error);
    }
  };

  return {
    ready: ready && draftSessionId !== undefined && !creation.isPending && !creation.isSuccess,
    ownsSession: sessionId => creation.isPending || ownedSessionIds.includes(sessionId),
    start,
  };
}
