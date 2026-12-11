import { useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Dispatch, ReactNode, SetStateAction } from 'react';
import { flushSync } from 'react-dom';

import { pendingHandoffSource } from '../hooks/useHandoffPrompt';
import { ChatCommandsContext } from './ChatCommandsContext';
import type { ChatCommandsApi, ComposerPreview } from './ChatCommandsContext';
import { ChatSessionContext } from './ChatSessionContext';
import { useChatCommandRegistry } from './useChatCommandRegistry';
import { createThreadDraftState } from '@/domains/agents/chat/drafts/thread-draft-state';
import type { PendingSend } from '@/domains/agents/chat/drafts/thread-draft-storage';

type DraftState = ReturnType<typeof createThreadDraftState>;

function initialDraftState(
  key: string | undefined,
  initialDraft: string,
  createState: (key: string | undefined) => DraftState,
) {
  const state = createState(key);
  // A saved draft is still being read here, so the host's text lands after it, not over it.
  if (initialDraft) {
    state.updateDraft(previous => ({
      ...previous,
      text: previous.text.trim() ? `${previous.text}\n\n${initialDraft}` : initialDraft,
    }));
  }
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
  const sessionId = useContext(ChatSessionContext)?.sessionId;
  const currentSession = useRef(sessionId);
  const shownState = useRef<DraftState | undefined>(undefined);
  // The session can change under a mounted composer, as a card's draft becomes the session it started, so the tab's
  // copy of a first prompt is looked up under the session the composer is in when storage reads or lets go of it. A
  // controller no longer shown reads nothing, as the session now is another one's, and lets go under its last one.
  const [createState] = useState(() => (key: string | undefined) => {
    let shownIn = currentSession.current;
    const live = () => shownState.current === state;
    const source = pendingHandoffSource(() => (live() ? (shownIn = currentSession.current) : shownIn));
    const state: DraftState = createThreadDraftState(key, {
      read: () => (live() ? source.read() : undefined),
      release: source.release,
    });
    return state;
  });
  const [saved, setSaved] = useState(() => initialDraftState(draftKey, initialDraft, createState));
  let active = saved;
  if (saved.key !== draftKey) {
    // A key arriving late, once the host knows who is signed in, keeps the same controller: what was typed and
    // every callback taken before it stay live. Another user or thread starts from its own saved draft.
    active =
      saved.key === undefined ? { key: draftKey, state: saved.state } : { key: draftKey, state: createState(draftKey) };
    setSaved(active);
  }
  const { state } = active;
  useLayoutEffect(() => {
    currentSession.current = sessionId;
    shownState.current = state;
  });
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
  const takePendingSend = async (send?: PendingSend, landed?: (send: PendingSend) => boolean) => {
    const gaveBack = await state.takePendingSend(send, landed);
    if (gaveBack) requestAnimationFrame(() => composerInputRef.current?.focus());
    return gaveBack;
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
    takePendingSend,
    dropPendingSend: state.dropPendingSend,
    markDraftSent: state.markDraftSent,
    submitComposer,
    commands,
    runComposerCommand,
  };

  return <ChatCommandsContext.Provider value={value}>{children}</ChatCommandsContext.Provider>;
}
