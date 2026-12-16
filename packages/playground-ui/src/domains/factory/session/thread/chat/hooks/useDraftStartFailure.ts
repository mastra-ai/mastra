import { useEffect, useEffectEvent, useId } from 'react';
import { useChatCommands } from '../context/ChatCommandsContext';
import type { DraftSessionStart } from '../context/DraftSessionStartContext';
import { useChatModels } from '../context/useChatModels';
import { useChatTranscript } from '../context/useChatTranscript';
import { useComposerImagesState } from '../context/useComposerImagesState';

/** A retry clears only the error from this draft's previous attempt, including one made before Back. */
export function useDraftStartFailure(start: DraftSessionStart | undefined) {
  const noticeId = useId();
  const { pushNotice, dismissNotice } = useChatTranscript();
  const { restoreComposerDraft } = useChatCommands();
  const { setImages } = useComposerImagesState();
  const { select } = useChatModels();

  function show(error: unknown) {
    const message = error instanceof Error ? error.message : 'Could not create the session. Try again.';
    pushNotice(message, 'error', noticeId);
  }

  // The original composer may have unmounted before it could give the failed prompt back.
  const restore = useEffectEvent(() => {
    const failure = start?.takeFailedStart?.();
    if (!failure) return;
    const { prompt, files, modelSelection } = failure.draft;
    restoreComposerDraft(prompt);
    if (files.length > 0) setImages(current => [...files, ...current]);
    void select?.(modelSelection).catch((error: unknown) => {
      pushNotice(error instanceof Error ? error.message : 'Could not restore the selected model.', 'error');
    });
    show(failure);
  });
  useEffect(() => restore(), []);

  return { show, dismiss: () => dismissNotice?.(noticeId) };
}
