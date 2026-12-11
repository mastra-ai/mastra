import type { ModelSelectionRequest } from '@mastra/client-js';
import { useEffect, useLayoutEffect, useRef } from 'react';
import { z } from 'zod';
import { useChatCommands } from '../context/ChatCommandsContext';

import type { PendingImage } from '../context/ComposerImagesContext';
import { useSessionHost } from '../context/SessionHostContext';
import { useChatSessionActions } from '../context/useChatSessionActions';
import { useChatSessionContext } from '../context/useChatSessionContext';
import { useChatTranscript } from '../context/useChatTranscript';
import { useComposerImagesState } from '../context/useComposerImagesState';
import { peekHandoffFiles, takeHandoffFiles } from '../services/handoffFiles';
import { readHandoffPrompt } from '../services/promptHandoff';
import type { PromptHandoff } from '../services/promptHandoff';
import { createLocalMessageId } from '../services/transcript';
import type { TimelineEntry } from '../services/transcript';
import type { PendingSend, TabPendingSend } from '@/domains/agents/chat/drafts/thread-draft-storage';

// History keeps a thread's route state, so only the tab that opened it may send its first prompt, once.
const unsentHandoffs = new Map<string, { modelSelection: ModelSelectionRequest; send?: PendingSend }>();

export function startPromptHandoff(
  sessionId: string,
  prompt: string,
  {
    shownMessageId,
    modelSelection,
  }: {
    modelSelection: ModelSelectionRequest;
    /** The draft's bubble for this prompt, which a thread that keeps the draft's transcript shows already. */
    shownMessageId?: string;
  },
): PromptHandoff {
  // The send is known by its message's id, so history that holds the message shows it landed.
  const send = prompt ? { id: shownMessageId ?? createLocalMessageId(), text: prompt } : undefined;
  unsentHandoffs.set(sessionId, { modelSelection, send });
  if (send) storePendingHandoff(sessionId, send);
  return { handoffPrompt: prompt, handoffShownMessageId: shownMessageId };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readHandoffField(state: unknown, key: keyof PromptHandoff): string | undefined {
  if (!isRecord(state)) return undefined;
  const value = state[key];
  return typeof value === 'string' && value ? value : undefined;
}

function toOutgoing(files: PendingImage[]) {
  return files.map(f => ({ data: f.data, mediaType: f.mediaType, filename: f.filename }));
}

// A stored user signal keeps what the sender put in its metadata, the id of the bubble it showed in among it.
const sentSignalSchema = z.object({ metadata: z.object({ clientMessageId: z.string() }) });

/**
 * Whether the transcript holds the server's copy of the message `id`. The server's echo keeps the bubble's id as its
 * key under an id of its own, and a stored signal keeps the bubble's id in its metadata, so it is found after a reload
 * or in another tab. The page's own bubble, or a copy still waiting on the server, shows nothing landed.
 */
function holdsMessage(entries: readonly TimelineEntry[], id: string): boolean {
  return entries.some(
    entry =>
      entry.kind === 'message' &&
      entry.deliveryStatus !== 'pending' &&
      entry.deliveryStatus !== 'failed' &&
      entry.message.content.metadata?.status !== 'pending' &&
      ((entry.id === id && entry.message.id !== id) ||
        sentSignalSchema.safeParse(entry.message.content.metadata?.signal).data?.metadata.clientMessageId === id),
  );
}

const pendingHandoffKey = (sessionId: string) => `factory-pending-handoff:${sessionId}`;

const pendingSendSchema = z.object({ id: z.string(), text: z.string() });

function storePendingHandoff(sessionId: string, send: PendingSend): void {
  try {
    sessionStorage.setItem(pendingHandoffKey(sessionId), JSON.stringify(send));
  } catch {
    // Browser storage can be unavailable; the current tab can still send.
  }
}

function readPendingHandoff(sessionId: string): PendingSend | undefined {
  let stored: string | null;
  try {
    stored = sessionStorage.getItem(pendingHandoffKey(sessionId));
  } catch {
    return undefined;
  }
  if (!stored) return undefined;
  try {
    const parsed = pendingSendSchema.safeParse(JSON.parse(stored));
    if (parsed.success) return parsed.data;
  } catch {
    // Not JSON, so the prompt alone, as tabs opened before sends had ids kept it.
  }
  return { id: stored, text: stored };
}

// Only the send with `id` goes, so a tab never forgets a first prompt it did not settle.
function clearPendingHandoff(sessionId: string, id: string): void {
  if (readPendingHandoff(sessionId)?.id !== id) return;
  try {
    sessionStorage.removeItem(pendingHandoffKey(sessionId));
  } catch {
    // Storage can be unavailable; the message is already sent.
  }
}

/**
 * The tab's copy of a session's first prompt, kept until the session's saved draft holds it. `sessionId` is read each
 * time, as a composer can stay mounted while its draft becomes the session it started.
 */
export function pendingHandoffSource(sessionId: () => string | undefined): TabPendingSend {
  return {
    read: () => {
      const current = sessionId();
      return current ? readPendingHandoff(current) : undefined;
    },
    release: id => {
      const current = sessionId();
      if (current) clearPendingHandoff(current, id);
    },
  };
}

export function useHandoffPrompt(): void {
  const { location, navigate } = useSessionHost();
  const { sessionId, sessionEnabled } = useChatSessionContext();
  const { transcript, initialHistoryReady, localUser, clearPending, pushNotice } = useChatTranscript();
  const { takePendingSend, dropPendingSend } = useChatCommands();
  const { setImages } = useComposerImagesState();
  const { send: sendMessage, model } = useChatSessionActions();
  const handedOff = useRef(false);
  const recovered = useRef(false);
  // Set once the prompt shows: the bubble it shows in, which its send keeps.
  const shown = useRef<{ messageId: string | undefined } | null>(null);
  // Read when storage holds a send, which can be after this render, so it answers with what the page shows then.
  const entries = useRef(transcript.entries);
  useLayoutEffect(() => {
    entries.current = transcript.entries;
  });
  const prompt = readHandoffPrompt(location.state);
  const shownMessageId = readHandoffField(location.state, 'handoffShownMessageId');
  const promptShown = shownMessageId !== undefined && transcript.entries.some(entry => entry.id === shownMessageId);

  useEffect(() => {
    if (handedOff.current) return;
    const startOn = async (selection: ModelSelectionRequest) => {
      if (selection.kind === 'default') return;
      await model
        ?.setSelection(selection)
        .catch((error: unknown) =>
          pushNotice(error instanceof Error ? error.message : 'Could not start on the picked model.', 'error'),
        );
    };
    // The prompt shows as soon as the thread opens, while its session may still
    // be being created; it sends once the session exists.
    if (prompt !== undefined && !shown.current) {
      const handoff = unsentHandoffs.get(sessionId);
      if (!handoff) {
        navigate({ pathname: location.pathname, search: location.search }, { replace: true, state: null });
        return;
      }
      const files = peekHandoffFiles(sessionId);
      const showsPrompt = !promptShown && (prompt || files.length > 0);
      shown.current = {
        messageId: showsPrompt ? localUser(prompt, false, toOutgoing(files), handoff.send?.id) : shownMessageId,
      };
    }
    if (!sessionEnabled) return;
    if (prompt === undefined) {
      // History tells whether a message left pending landed, so recovery waits until it is read.
      if (recovered.current || !initialHistoryReady) return;
      recovered.current = true;
      const left = unsentHandoffs.get(sessionId);
      unsentHandoffs.delete(sessionId);
      const interruptedFiles = takeHandoffFiles(sessionId);
      void takePendingSend(undefined, send => holdsMessage(entries.current, send.id)).then(async gaveBack => {
        if (!gaveBack && interruptedFiles.length === 0) return;
        if (left) await startOn(left.modelSelection);
        if (interruptedFiles.length > 0) setImages(current => [...interruptedFiles, ...current]);
        pushNotice('The previous message may not have been sent. Check the transcript before retrying.', 'error');
      });
      return;
    }
    handedOff.current = true;
    const handoff = unsentHandoffs.get(sessionId);
    unsentHandoffs.delete(sessionId);
    const files = takeHandoffFiles(sessionId);
    // Never auto-resend after an interruption: the server may already have accepted the message.
    navigate({ pathname: location.pathname, search: location.search }, { replace: true, state: null });
    if (!prompt && files.length === 0) return;
    const outgoing = toOutgoing(files);
    void (async () => {
      if (handoff) await startOn(handoff.modelSelection);
      // With thread signals this resolves once the server accepted the message, so the send is forgotten then. A
      // server without them answers when the reply ends, so a reload or another page before then may give it back.
      await sendMessage({ text: prompt, files: outgoing, shownMessageId: shown.current?.messageId });
      if (handoff?.send) void dropPendingSend(handoff.send.id);
    })().catch(error => {
      if (handoff?.send) void takePendingSend(handoff.send);
      setImages(current => [...files, ...current]);
      clearPending();
      const reason = error instanceof Error ? error.message : 'The message could not be sent.';
      // A 4xx means the server refused the message. Anything else (network
      // failure, 5xx) can come after the server accepted it, so warn before a
      // retry posts it twice.
      pushNotice(
        isRejectedRequest(error)
          ? reason
          : `${reason} The message may have been sent. Check the transcript before retrying.`,
        'error',
      );
    });
  }, [
    clearPending,
    localUser,
    location.pathname,
    location.search,
    navigate,
    prompt,
    promptShown,
    shownMessageId,
    pushNotice,
    takePendingSend,
    dropPendingSend,
    sessionId,
    sendMessage,
    model,
    sessionEnabled,
    initialHistoryReady,
    setImages,
  ]);
}

function isRejectedRequest(error: unknown): boolean {
  const status = typeof error === 'object' && error !== null ? (error as { status?: unknown }).status : undefined;
  return typeof status === 'number' && status >= 400 && status < 500;
}
