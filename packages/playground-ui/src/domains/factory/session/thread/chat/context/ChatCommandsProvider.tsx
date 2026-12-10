import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Dispatch, ReactNode, SetStateAction } from 'react';
import { flushSync } from 'react-dom';

import { ChatCommandsContext } from './ChatCommandsContext';
import type { ChatCommandsApi, ComposerPreview } from './ChatCommandsContext';
import { useChatCommandRegistry } from './useChatCommandRegistry';
import { createThreadDraftState } from '@/domains/agents/chat/drafts/thread-draft-state';

function composerDraftState(
  key: string | undefined,
  heldText: string,
  /** Text given back while there was no key, each waiting to hear whether the first key saved it. */
  unsavedRestores: ((saved: boolean) => void)[] = [],
) {
  const state = createThreadDraftState(key);
  // A saved draft is still being read here, so text the composer already holds lands after it, not over it.
  if (heldText) {
    state.updateDraft(previous => ({
      ...previous,
      text: previous.text.trim() ? `${previous.text}\n\n${heldText}` : heldText,
    }));
  }
  return { key, state, unsavedRestores };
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
    // Saving that starts late, once the host knows who is signed in, keeps what was typed until then.
    // Another user or thread starts from its own saved draft.
    active =
      saved.key === undefined
        ? composerDraftState(draftKey, saved.state.getSnapshot().draft.text, saved.unsavedRestores)
        : composerDraftState(draftKey, '');
    setSaved(active);
  }
  const { state } = active;
  const snapshot = useSyncExternalStore(state.subscribe, state.getSnapshot, state.getSnapshot);
  // Text given back before there was a key is saved once the first key's draft holds it.
  useEffect(() => {
    if (active.key === undefined) return;
    const restores = active.unsavedRestores.splice(0);
    if (restores.length > 0) void active.state.saveNow().then(done => restores.forEach(resolve => resolve(done)));
  }, [active]);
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
  // held the message for a reload can let it go once this browser holds it. Without a key that waits for one,
  // so a host that never names the viewer keeps its own copy.
  const restoreComposerDraft = (draft: string) => {
    setComposerDraft(current => (current.trim() ? `${draft}\n\n${current}` : draft));
    requestAnimationFrame(() => composerInputRef.current?.focus());
    if (active.key !== undefined) return state.saveNow();
    return new Promise<boolean>(resolve => active.unsavedRestores.push(resolve));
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
