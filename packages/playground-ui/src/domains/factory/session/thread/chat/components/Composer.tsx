import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { useContext, useEffect, useEffectEvent, useId, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { useChatCommands } from '../context/ChatCommandsContext';
import { isEndedPrompt } from '../context/ChatSessionActionsContext';
import type { PendingImage } from '../context/ComposerImagesContext';
import { DraftSessionStartContext } from '../context/DraftSessionStartContext';
import { useSessionHost } from '../context/SessionHostContext';
import { useChatConnection } from '../context/useChatConnection';
import { useChatModels } from '../context/useChatModels';

import { useChatSessionActions } from '../context/useChatSessionActions';
import { useChatSessionContext } from '../context/useChatSessionContext';
import { useChatTranscript } from '../context/useChatTranscript';
import { useSessionNavigate } from '../context/useSessionNavigate';
import { useComposerConnectionNotice } from '../hooks/useComposerConnectionNotice';
import { useCreateUserSessionFromDraft } from '../hooks/useCreateUserSessionFromDraft';
import { clearPendingHandoff } from '../hooks/useHandoffPrompt';
import { usePendingPlanFeedback } from '../hooks/usePendingPlanFeedback';
import { usePreparingThreadId } from '../hooks/usePreparingThreadId';
import { commandRequiresReadySession, isSlashCommand } from '../services/commands';
import { mergeDictation } from '../services/dictation';
import { ComposerVoiceButton } from './ComposerVoiceButton';
import { StatusLine } from './StatusLine';
import { ModelPicker } from './StatusLine/ModelPicker';
import { useComposerImages } from './useComposerImages';
import { useInitializingPlaceholder } from './useInitializingPlaceholder';
import { useVoiceDictation } from './useVoiceDictation';
import { SessionComposer } from '@/domains/chat/transcript';
import { ComposerAnnotations, formatAnnotatedMessage, useChatAnnotations } from '@/ds/components/ai/annotations';
import type { ChatAnnotation } from '@/ds/components/ai/annotations';
import { useComposerCommands } from '@/ds/components/Composer';
import type { ComposerInputProps } from '@/ds/components/Composer';
import { useOptionalMessageScroller } from '@/ds/components/MessageScroller';

type ComposerProps = Pick<ComposerInputProps, 'variant'> & {
  /** Leads the status row below the composer, e.g. who is steering this session. */
  statusLead?: ReactNode;
};

function sendTitleFor(state: {
  waitsOnConnection: boolean;
  chatPreparing: boolean;
  startingDraft: boolean;
  dictating: boolean;
}): string | undefined {
  if (state.waitsOnConnection) return 'You can send once reconnected';
  if (state.chatPreparing) return 'Initializing session…';
  if (state.startingDraft) return 'Starting session…';
  if (state.dictating) return 'Finish dictation to send';
  return undefined;
}

export function Composer({ variant = 'inline', statusLead }: ComposerProps) {
  const { sessionId, sessionEnabled, baseUrl, factorySessionState } = useChatSessionContext();
  const { routeKind, links, composerPlaceholder, data } = useSessionHost();
  const navigate = useSessionNavigate();
  const { voice } = data;
  const onDraftComposer = routeKind === 'draft';
  const draftStart = useContext(DraftSessionStartContext);
  // Deprecated, removed at the next major: a user draft whose host provides no start creates its session
  // the way it did before `DraftSessionStartContext`, through `SessionHostData.createUserSession`.
  const legacyUserDraft = draftStart === undefined && routeKind === 'user-draft';
  const createUserSessionFromDraft = useCreateUserSessionFromDraft();
  const onDraft = draftStart !== undefined || legacyUserDraft;
  const { status } = useChatConnection();
  const connectionNotice = useComposerConnectionNotice(status);
  const connectionLost = connectionNotice !== undefined;
  const { busy, phase, localUser, failLocalUser, reset, clearPending, pushNotice, dismissNotice } = useChatTranscript();
  // A failed start's notice belongs to that attempt: the next one takes it back, so it can't read the run
  // that start sends as failed.
  const startFailureNoticeId = useId();
  const chatPreparing = phase === 'initializing';
  const scroller = useOptionalMessageScroller();
  const { isLoading: modelLoading, error: modelError } = useChatModels();
  const {
    commands,
    composerDraft: draft,
    composerPreview: preview,
    composerInputRef: inputRef,
    setComposerDraft,
    runComposerCommand,
  } = useChatCommands();

  const { annotations, takeAnnotations, restoreAnnotations } = useChatAnnotations();
  const actions = useChatSessionActions();
  const planFeedback = usePendingPlanFeedback();

  const preparingThreadId = usePreparingThreadId();
  const liveRun = phase === 'working' && !preparingThreadId && sessionEnabled;
  const blocked = draftStart
    ? !draftStart.ready
    : legacyUserDraft
      ? !factorySessionState
      : status !== 'ready' && !preparingThreadId;
  // A draft send waits for a model still loading, so only a model that failed to load holds it back.
  const draftModelFailed = onDraft && modelError !== undefined;
  const [heldDraftText, setHeldDraftText] = useState<string>();
  const startingDraft = heldDraftText !== undefined;
  const attachDisabled = blocked || chatPreparing || planFeedback.pending || startingDraft;
  const { images, setImages, removeImage, onPaste, onDrop, addFiles } = useComposerImages({
    disabled: chatPreparing || planFeedback.pending || startingDraft,
  });
  const composerDisabled = startingDraft || blocked || planFeedback.isSubmitting;
  const updateDraft = setComposerDraft;
  const insertTranscript = (transcript: string, replacing: string) => {
    updateDraft(current => mergeDictation(current, replacing, transcript));
    if (!replacing) inputRef.current?.focus();
  };
  const dictation = useVoiceDictation({
    voice,
    onTranscript: insertTranscript,
    onError: message => pushNotice(message, 'error'),
  });
  const dictating = dictation.state !== 'idle';
  const sendDisabled = composerDisabled || draftModelFailed || chatPreparing || dictating;
  const draftImagesCanBeSent = !planFeedback.pending && !liveRun;
  const shownText = preview?.text ?? draft;
  const hasSubmittableDraft =
    shownText.trim().length > 0 || annotations.length > 0 || (images.length > 0 && draftImagesCanBeSent);
  // Typing never waits on the connection or a card's repository choice: those only hold back sending. A draft
  // held for its model stays focusable but read-only, since it goes out as held.
  const textareaDisabled = planFeedback.isSubmitting && !chatPreparing;
  const initializingPlaceholder = useInitializingPlaceholder(chatPreparing, draft.length === 0);
  const normalPlaceholder = planFeedback.pending
    ? 'Give feedback on this plan'
    : liveRun
      ? 'Steer the agent'
      : (composerPlaceholder ?? 'Ask Mastra Code');
  const placeholder = initializingPlaceholder ?? normalPlaceholder;
  const sendTitle = sendTitleFor({
    waitsOnConnection: connectionLost && !onDraft && blocked,
    chatPreparing,
    startingDraft,
    dictating,
  });

  const createThread = async () => {
    const thread = await actions.createThread();
    reset(thread.id);
    return thread.id;
  };

  const seedThreadMessageCache = (threadId: string, text: string, files: PendingImage[]) => {
    const message: MastraDBMessage = {
      id: `local-${Date.now()}`,
      role: 'user',
      createdAt: new Date(),
      content: {
        format: 2,
        parts: [
          { type: 'text', text },
          ...files.map(f => ({ type: 'file' as const, data: f.data, mimeType: f.mediaType })),
        ],
      },
    };
    actions.seedThreadMessages?.(threadId, [message]);
  };

  const send = async (text: string, files: PendingImage[]) => {
    if (!text.trim() && files.length === 0) return;
    const outgoing = files.map(f => ({ data: f.data, mediaType: f.mediaType, filename: f.filename }));
    if (onDraftComposer) {
      const threadId = await createThread();
      const shownMessageId = localUser(text, false, outgoing);
      await actions.send({ text, files: outgoing, shownMessageId });
      clearPendingHandoff(sessionId);
      seedThreadMessageCache(threadId, text, files);
      navigate(links.channelThread(threadId), { replace: true });
      return;
    }
    const shownMessageId = localUser(text, false, outgoing);
    await actions.send({ text, files: outgoing, shownMessageId });
    clearPendingHandoff(sessionId);
  };

  // Images leave the composer while in flight and come back if the send fails.
  const withPendingImages = async (run: (files: PendingImage[]) => Promise<unknown>) => {
    const files = images;
    setImages([]);
    try {
      await run(files);
    } catch (error) {
      setImages(current => [...files, ...current]);
      throw error;
    }
  };

  const steer = async (text: string) => {
    if (!text.trim()) return;
    const localId = localUser(text, true);
    scroller?.scrollToEnd({ behavior: 'smooth' });
    try {
      await actions.send({ text, shownMessageId: localId });
      clearPendingHandoff(sessionId);
    } catch (error) {
      failLocalUser(localId);
      throw error;
    }
  };

  const submitInput = (text: string) => {
    if (onDraft && modelLoading && !isSlashCommand(text)) {
      setHeldDraftText(text);
      return;
    }
    const runsCommand = !planFeedback.pending && isSlashCommand(text);
    const sentAnnotations = runsCommand ? [] : takeAnnotations();
    updateDraft('');
    void handleInput(text, sentAnnotations).catch(error => {
      restoreAnnotations(sentAnnotations);
      if (planFeedback.pending) updateDraft(text);
      clearPending();
      pushNotice(error instanceof Error ? error.message : 'The message could not be sent.', 'error');
    });
  };

  const sendHeldDraft = useEffectEvent((text: string) => {
    setHeldDraftText(undefined);
    if (modelError) pushNotice(modelError.message, 'error');
    else submitInput(text);
  });
  useEffect(() => {
    if (heldDraftText !== undefined && !modelLoading) sendHeldDraft(heldDraftText);
  }, [heldDraftText, modelLoading]);

  const onSubmit = (e: { preventDefault: () => void }) => {
    e.preventDefault();
    if (sendDisabled || !hasSubmittableDraft) return;
    submitInput(shownText.trim());
  };

  const commandMenu = useComposerCommands({
    commands,
    value: shownText,
    onValueChange: updateDraft,
    inputRef,
    enabled: !planFeedback.pending,
    onSubmit: text => {
      if (!sendDisabled) submitInput(text);
    },
  });

  const onComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.defaultPrevented) return;
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      onSubmit(e);
    }
  };

  async function handleInput(text: string, sentAnnotations: readonly ChatAnnotation[]) {
    const message = formatAnnotatedMessage(text, sentAnnotations);
    if (planFeedback.pending) {
      const answered = await planFeedback.submitFeedback(message).then(
        () => true,
        error => {
          // The plan's run has ended, so nothing reads this as feedback; send it as a message.
          if (isEndedPrompt(error)) return false;
          throw error;
        },
      );
      if (answered) {
        setImages([]);
        return;
      }
    }
    if (onDraft && isSlashCommand(text)) {
      if (commandRequiresReadySession(commands, text)) {
        updateDraft(text);
        pushNotice('This command needs a session. Send a prompt to create one first.');
      } else {
        await runComposerCommand(text);
      }
      return;
    }
    if (draftStart) {
      dismissNotice?.(startFailureNoticeId);
      try {
        await withPendingImages(async files => draftStart.start({ prompt: message, files }));
      } catch (error) {
        updateDraft(text);
        restoreAnnotations(sentAnnotations);
        clearPending();
        pushNotice(
          error instanceof Error ? error.message : 'Could not create the session. Try again.',
          'error',
          startFailureNoticeId,
        );
      }
      return;
    }
    if (legacyUserDraft) {
      try {
        await withPendingImages(async files => createUserSessionFromDraft({ prompt: message, files }));
      } catch (error) {
        updateDraft(text);
        throw error;
      }
      return;
    }
    if (preparingThreadId && isSlashCommand(text) && commandRequiresReadySession(commands, text)) {
      updateDraft(text);
      pushNotice('Commands run once the session is ready.');
      return;
    }
    if (await runComposerCommand(text)) return;
    if (liveRun) {
      await steer(message);
      return;
    }
    await withPendingImages(files => send(message, files));
  }

  return (
    <SessionComposer
      onSubmit={onSubmit}
      onDrop={onDrop}
      connectionNotice={connectionNotice}
      busy={busy || chatPreparing || startingDraft}
      suggestions={commandMenu.suggestionsProps}
      annotations={<ComposerAnnotations />}
      images={images}
      onRemoveImage={removeImage}
      onAddFiles={addFiles}
      attachDisabled={attachDisabled}
      input={{
        ...commandMenu.inputProps,
        ref: inputRef,
        onKeyDown: onComposerKeyDown,
        onPaste,
        placeholder,
        disabled: textareaDisabled,
        readOnly: preview !== undefined || startingDraft,
        style: preview ? { height: preview.height } : undefined,
        variant,
      }}
      actions={
        <>
          <ModelPicker />
          {voice && (
            <ComposerVoiceButton
              voice={voice}
              disabled={textareaDisabled || preview !== undefined || startingDraft}
              dictation={dictation}
            />
          )}
        </>
      }
      showAbort={liveRun && !hasSubmittableDraft}
      sendDisabled={sendDisabled || !hasSubmittableDraft}
      sendTitle={sendTitle}
      onAbort={() => void actions.abort()}
      status={<StatusLine>{statusLead}</StatusLine>}
    />
  );
}
