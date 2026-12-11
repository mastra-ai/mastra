import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Dispatch, ReactNode, SetStateAction } from 'react';
import { flushSync } from 'react-dom';

import { ChatCommandsContext } from './ChatCommandsContext';
import type { ChatCommandsApi, ComposerPreview } from './ChatCommandsContext';
import { useChatCommandRegistry } from './useChatCommandRegistry';
import { createThreadDraftState } from '@/domains/agents/chat/drafts/thread-draft-state';

function initialDraftState(key: string | undefined, initialDraft: string) {
  const state = createThreadDraftState(key);
  // A saved draft is still being read here, so the host's text lands after it, not over it.
  if (initialDraft) {
    state.updateDraft(previous => ({
      ...previous,
      text: previous.text.trim() ? `${previous.text}\n\n${initialDraft}` : initialDraft,
    }));
  }
  return { key, state };
}

// The saved draft may already hold the message, since the tab keeps its copy until a save is known to hold it.
function withGivenBack(current: string, message: string) {
  if (current.includes(message)) return current;
  return current.trim() ? `${message}\n\n${current}` : message;
}

export function ChatCommandsProvider({
  children,
  initialDraft = '',
  draftKey,
}: {
  children: ReactNode;
  initialDraft?: string;
  /**
   * Saves the composer's text in this browser under this key, a `thread-draft-storage` key, so a reload or
   * another visit gives it back. Without one the text lives as long as the provider.
   */
  draftKey?: string;
}) {
  const [saved, setSaved] = useState(() => initialDraftState(draftKey, initialDraft));
  let active = saved;
  if (saved.key !== draftKey) {
    // A key arriving late, once the host knows who is signed in, keeps the same controller: what was typed and
    // every callback taken before it stay live. Another user or thread starts from its own saved draft.
    active =
      saved.key === undefined
        ? { key: draftKey, state: saved.state }
        : { key: draftKey, state: createThreadDraftState(draftKey) };
    setSaved(active);
  }
  const { state } = active;
  const snapshot = useSyncExternalStore(state.subscribe, state.getSnapshot, state.getSnapshot);
  // Starts saving a controller made before the key arrived; a controller made with its key ignores this.
  useEffect(() => {
    if (draftKey !== undefined) void state.persistUnder(draftKey);
  }, [state, draftKey]);
  // Attachments a Studio composer saved under the same key stay in the record untouched.
  const setComposerDraft: Dispatch<SetStateAction<string>> = value =>
    state.updateDraft(previous => ({
      ...previous,
      text: typeof value === 'function' ? value(previous.text) : value,
    }));
  const [composerPreview, setPreview] = useState<ComposerPreview>();
  const composerInputRef = useRef<HTMLTextAreaElement>(null);
  // Measured before the preview lands: a composer that grew to fit it would move what the pointer is on.
  const showComposerPreview = (text: string) => {
    const height = composerInputRef.current?.getBoundingClientRect().height;
    setPreview(height === undefined ? undefined : { text, height });
  };
  const clearComposerPreview = (text: string) => setPreview(current => (current?.text === text ? undefined : current));
  const prefillComposer = (draft: string) => {
    setComposerDraft(draft);
    requestAnimationFrame(() => composerInputRef.current?.focus());
  };
  // Gives back a message that never sent without dropping what was typed since, and saves it at once: whoever
  // held the message for a reload can let it go once this browser holds it. That waits for a key and through
  // failed saves, so a host that never names the viewer, or a browser that never saves, keeps its own copy.
  const restoreComposerDraft = (draft: string) => {
    setComposerDraft(current => withGivenBack(current, draft));
    requestAnimationFrame(() => composerInputRef.current?.focus());
    return state.saveNow();
  };
  // Committed before submitting so the composer's own Send path, gates included, reads it.
  const submitComposer = (draft: string) => {
    flushSync(() => setComposerDraft(draft));
    composerInputRef.current?.form?.requestSubmit();
  };
  const { commands, runComposerCommand } = useChatCommandRegistry(prefillComposer);

  const value: ChatCommandsApi = {
    composerDraft: snapshot.draft.text,
    composerRestoring: snapshot.status.restoring,
    composerDraftError: snapshot.status.error,
    composerPreview,
    composerInputRef,
    setComposerDraft,
    showComposerPreview,
    clearComposerPreview,
    prefillComposer,
    restoreComposerDraft,
    submitComposer,
    commands,
    runComposerCommand,
  };

  return <ChatCommandsContext.Provider value={value}>{children}</ChatCommandsContext.Provider>;
}
