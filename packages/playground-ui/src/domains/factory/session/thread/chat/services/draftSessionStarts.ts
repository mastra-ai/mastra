import type { ModelSelectionRequest } from '@mastra/client-js';
import type { QueryClient } from '@tanstack/react-query';

import type { PendingImage } from '../context/ComposerImagesContext';

export function draftSessionStartKey(draftId: string) {
  return ['factory', 'draft-session-start', draftId] as const;
}

export interface DraftFirstPrompt {
  prompt: string;
  files: PendingImage[];
  modelSelection: ModelSelectionRequest;
}

export class DraftStartFailure extends Error {
  constructor(
    readonly draft: DraftFirstPrompt,
    cause: unknown,
  ) {
    const message = cause instanceof Error ? cause.message : 'Session creation failed';
    super(`Could not create the session: ${message}. Try again.`, { cause });
  }
}

/** A returning route must wait for the handoff as well as the session record. Leaving cancels only the wait. */
export function awaitDraftSessionStart(client: QueryClient, draftId: string, signal: AbortSignal) {
  const cache = client.getMutationCache();
  const start = cache.find({ mutationKey: draftSessionStartKey(draftId), status: 'pending' });
  if (!start || signal.aborted) return;

  return new Promise<void>(resolve => {
    function finish() {
      unsubscribe();
      signal.removeEventListener('abort', finish);
      resolve();
    }
    const unsubscribe = cache.subscribe(event => {
      if (event.mutation !== start) return;
      if (event.type === 'removed' || start.state.status !== 'pending') finish();
    });
    signal.addEventListener('abort', finish, { once: true });
  });
}

/** The original composer consumes a failure if it is still mounted. Otherwise the returning composer gets it. */
export function takeFailedDraftStart(client: QueryClient, draftId: string) {
  const cache = client.getMutationCache();
  const start = cache.find({ mutationKey: draftSessionStartKey(draftId), status: 'error' });
  if (!start || !(start.state.error instanceof DraftStartFailure)) return;
  cache.remove(start);
  return start.state.error;
}
