import { useRef, useState, useSyncExternalStore } from 'react';
import type { Dispatch, ReactNode, SetStateAction } from 'react';
import { flushSync } from 'react-dom';

import { ChatCommandsContext } from './ChatCommandsContext';
import type { ChatCommandsApi, ComposerPreview } from './ChatCommandsContext';
import { useChatCommandRegistry } from './useChatCommandRegistry';
import { createThreadDraftState } from '@/domains/agents/chat/drafts/thread-draft-state';

function composerDraftState(key: string | undefined, initialDraft: string) {
  const state = createThreadDraftState(key);
  // A saved draft is still being read here, so the host's text lands once it is and replaces it.
  if (initialDraft) state.updateDraft({ text: initialDraft, attachments: [] });
  return { key, state };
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
  const [saved, setSaved] = useState(() => composerDraftState(draftKey, initialDraft));
  let active = saved;
  if (saved.key !== draftKey) {
    active = composerDraftState(draftKey, '');
    setSaved(active);
  }
  const { state } = active;
  const snapshot = useSyncExternalStore(state.subscribe, state.getSnapshot, state.getSnapshot);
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
  // Gives back a message that never sent without dropping what was typed since. The composer may hold it
  // already: a reload restores a saved draft before the interrupted send gives its text back.
  const restoreComposerDraft = (draft: string) => {
    setComposerDraft(current => (current.trim() && current !== draft ? `${draft}\n\n${current}` : draft));
    requestAnimationFrame(() => composerInputRef.current?.focus());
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
