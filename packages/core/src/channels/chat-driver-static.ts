import type { Adapter, Thread } from 'chat';

import type { IMastraLogger } from '../logger/logger';
import type { AgentChunkType } from '../stream/types';
import { fitApprovalButtons } from './formatting';
import type { PendingApprovalRecord, RunningToolCards } from './stream-helpers';
import {
  ToolTracker,
  chunkToFallbackMessage,
  cleanBufferedText,
  editOrPostMessage,
  postFileAttachment,
  postStreamError,
  postTripwire,
  privateEditTarget,
  privateRecipient,
  renderBuiltInToolEvent,
  outcomeCardId,
  retireToolCard,
  settledApprovalCard,
} from './stream-helpers';
import type { PostableMessage, ToolDisplayEvent, ToolDisplayFn } from './types';

export interface StaticDriverArgs {
  stream: AsyncIterable<AgentChunkType<any>>;
  chatThread: Thread;
  adapter: Adapter;
  /** After `resolveToolDisplay`, non-streaming tool display is one of these. */
  toolDisplay: 'cards' | 'text' | 'hidden';
  /**
   * Optional function-form `toolDisplay` callback. When set, the built-in
   * renderers are bypassed and this is called once per tool lifecycle event
   * (running, result, error, approval).
   */
  toolDisplayFn?: ToolDisplayFn;
  channelToolNames: Set<string>;
  logger?: IMastraLogger;
  onApprovalPosted: (toolCallId: string, record: PendingApprovalRecord) => void;
  getPendingApproval: (toolCallId: string) => PendingApprovalRecord | undefined;
  takePendingApproval: (toolCallId: string) => PendingApprovalRecord | undefined;
  /** Resolves once an Approve click's own edit of this card has landed, so the tool's outcome lands after it. */
  beforeCardOutcome?: (messageId: string) => Promise<void>;
  /** Lets the process rendering a tool call's outcome retire a running card another process posted. */
  runningToolCards?: RunningToolCards;
  /** Optional adapter-supplied formatter for `error` chunks; defaults to a plain prefix. */
  formatError?: (error: Error) => unknown;
  /**
   * Dialect for the final reply text. `'markdown'` (the absent-value default)
   * posts the buffered reply as `{ markdown }`; `'plain'` posts the bare string.
   */
  textFormat?: 'markdown' | 'plain';
  /**
   * What to do with buffered text when an `abort` chunk arrives.
   * `'flush'` (the absent-value default) posts the partial buffered text;
   * `'discard'` drops it and posts nothing.
   */
  onAbort?: 'flush' | 'discard';
  /** Who sent the message that started the run; gets `visibility: 'requester'` tool messages. */
  requesterId?: string;
}

/**
 * Static (non-streaming) driver: consumes `AgentChunkType<any>` chunks and
 * renders them through discrete `chatThread.post` / `adapter.editMessage`
 * calls. Handles `'cards'` (per-tool "Running…" → "Result" cards) and
 * `'hidden'` (silent tool execution, one final text post) tool-display modes.
 *
 * No streaming session is opened — text accumulates in a buffer and flushes
 * on any side-effect (tool call, file, finish, error). OM `data-om-*` chunks
 * are intentionally ignored: OM widgets only render inside a streaming Plan.
 */
export async function runStaticDriver({
  stream,
  chatThread,
  adapter,
  toolDisplay,
  toolDisplayFn,
  channelToolNames,
  logger,
  onApprovalPosted,
  getPendingApproval,
  takePendingApproval,
  beforeCardOutcome,
  runningToolCards,
  formatError,
  textFormat,
  onAbort,
  requesterId,
}: StaticDriverArgs): Promise<void> {
  const platform = adapter.name;

  /**
   * Dispatch a tool lifecycle event to either the user-supplied
   * `toolDisplayFn` or the built-in `'cards'`/`'text'` renderer. Returns
   * `null` when the fn returned `undefined` (skip) or `{ kind: 'post', message: null }`.
   * `{ kind: 'stream' }` is flattened to a plain-text fallback since the
   * static driver has no streaming session to push into. `privateTo` names the
   * only user a `visibility: 'requester'` result goes to.
   */
  const renderToolEvent = (event: ToolDisplayEvent): { message: PostableMessage; privateTo?: string } | null => {
    const toEveryone = (message: PostableMessage | null) => (message == null ? null : { message });
    if (toolDisplayFn) {
      const result = toolDisplayFn(event, { mode: 'static', platform });
      // Approval requests must remain actionable even when a custom renderer
      // intentionally suppresses ordinary tool chatter. A nullish result for
      // an approval event falls back to the built-in card with Approve/Deny
      // buttons; other events remain opt-out via `undefined`.
      if (result == null) {
        return toEveryone(event.kind === 'approval' ? renderBuiltInToolEvent(event, 'cards') : null);
      }
      if (result.kind === 'post') {
        // Skip blank posts so a fn that intentionally returns "" doesn't
        // post an empty message into the chat.
        const fallbackApproval = () =>
          toEveryone(event.kind === 'approval' ? renderBuiltInToolEvent(event, 'cards') : null);
        if (result.message == null) return fallbackApproval();
        if (typeof result.message === 'string' && result.message.trim().length === 0) return fallbackApproval();
        if (
          typeof result.message === 'object' &&
          'markdown' in result.message &&
          result.message.markdown.trim().length === 0
        ) {
          return fallbackApproval();
        }
        return { message: result.message, privateTo: privateRecipient(result, chatThread, requesterId) };
      }
      if (result.kind === 'stream') {
        const message = chunkToFallbackMessage(result.chunk);
        return toEveryone(message ?? (event.kind === 'approval' ? renderBuiltInToolEvent(event, 'cards') : null));
      }
      return null;
    }
    if (toolDisplay === 'hidden') {
      return toEveryone(event.kind === 'approval' ? renderBuiltInToolEvent(event, 'cards') : null);
    }
    return toEveryone(renderBuiltInToolEvent(event, toolDisplay));
  };

  const tracker = new ToolTracker();
  let textBuffer = '';

  // Stash messageId of the eager "Running…" card per toolCallId so the
  // tool-result / tool-error handler can edit the same message instead of
  // posting a second one. (The tracker captures the display data; this map
  // captures the platform-specific message handle.)
  const toolMessageIds = new Map<string, string | undefined>();
  // Tool calls whose approval card this driver rendered, onto its running card when it had one.
  const approvalsShown = new Set<string>();

  const flushText = async () => {
    // `cleanBufferedText` removes U+200B/U+FEFF everywhere and trims
    // whitespace/ZWNJ/ZWJ only at the edges, so internal joiners survive.
    const cleaned = cleanBufferedText(textBuffer);
    if (cleaned) {
      try {
        await chatThread.post(textFormat === 'plain' ? cleaned : { markdown: cleaned });
      } catch (e) {
        logger?.debug('[CHANNEL] Failed to post buffered text', { error: e });
      }
    }
    textBuffer = '';
  };

  // Messages shown only to the requester; a private message edits only one of these.
  const privateIds = new Set<string>();
  const editOrPost = async (
    messageId: string | undefined,
    content: PostableMessage,
    privateTo?: string,
    /** The card's approval record, which says whether everyone or only the requester sees it. */
    card?: PendingApprovalRecord,
  ) => {
    if (card?.private && messageId) privateIds.add(messageId);
    // A record without an audience came from another instance's click, so whether everyone sees the
    // card is unknown. Whatever replaces a private or unknown card falls back to the requester alone,
    // so a failed edit never posts it to the channel.
    const unknownAudience = card !== undefined && card.private === undefined;
    const fallbackPrivately = !!messageId && (privateIds.has(messageId) || unknownAudience);
    const to = privateTo ?? (fallbackPrivately ? requesterId : undefined);
    // The card's audience, not the message's own visibility, keeps the fallback private.
    const privateOnly = fallbackPrivately;
    const target = privateEditTarget(messageId, privateTo, privateIds);
    return editOrPostMessage({
      adapter,
      chatThread,
      messageId: target,
      message: fitApprovalButtons(content, platform),
      privateTo: to,
      privateIds,
      privateOnly,
      logger,
    });
  };

  const retireCard = (messageId: string | undefined) =>
    retireToolCard({ adapter, chatThread, messageId, privateIds, logger });

  const shareRunningCard = async (runId: string, toolCallId: string, messageId: string | undefined) => {
    if (messageId)
      await runningToolCards?.remember(runId, toolCallId, { messageId, private: privateIds.has(messageId) });
  };
  // A tool call's cards: this process's own, and a public running card another process posted.
  const takeToolCards = async (runId: string, toolCallId: string) => {
    const own = toolMessageIds.get(toolCallId);
    toolMessageIds.delete(toolCallId);
    const shared = await runningToolCards?.take(runId, toolCallId);
    const leftover = shared && !shared.private && shared.messageId !== own ? shared.messageId : undefined;
    return { own, leftover };
  };

  // A tool's outcome goes to its answered card. This driver's own running card is retired only once
  // the outcome landed there. If it couldn't (say the answered card was deleted), the running card
  // takes the outcome instead, unless the answered card may be private: then everyone could see it.
  // An answered approval card shows how the call ended; edits after the click's own edit lands.
  const settleAnsweredCard = async (
    card: PendingApprovalRecord | undefined,
    tool: { displayName: string; argsSummary: string },
    completed: boolean,
  ) => {
    const settled = settledApprovalCard(card, { ...tool, completed });
    if (!settled) return;
    await beforeCardOutcome?.(settled.messageId);
    await editOrPost(settled.messageId, settled.message, undefined, card);
  };

  const settleOutcome = async (
    toolMessageId: string | undefined,
    messageId: string | undefined,
    content: PostableMessage,
    privateTo?: string,
    card?: PendingApprovalRecord,
    /** Another process's leftover running card, retired once the outcome landed. */
    alsoRetire?: string,
  ) => {
    if (messageId && card?.approval) await beforeCardOutcome?.(messageId);
    const landed = await editOrPost(messageId, content, privateTo, card);
    if (landed && alsoRetire && alsoRetire !== messageId) await retireCard(alsoRetire);
    if (!toolMessageId || toolMessageId === messageId) return;
    if (landed) await retireCard(toolMessageId);
    else if (!card || card.private === false) await editOrPost(toolMessageId, content, privateTo);
  };

  const resetRunState = () => {
    textBuffer = '';
    tracker.reset();
    toolMessageIds.clear();
    approvalsShown.clear();
  };

  for await (const chunk of stream) {
    // --- data-* parts: signal echoes + OM (ignored in static mode) ---
    const chunkType = chunk.type as string;
    if (typeof chunkType === 'string' && chunkType.startsWith('data-')) {
      if (chunkType === 'data-user-message') {
        // Flush any in-flight text so the agent's reply to the signal
        // posts as its own message after the user's signal echo.
        await flushText();
      }
      // OM and other data-* parts are dropped silently — no Plan widget to
      // render OM lifecycle into in static mode.
      continue;
    }

    if (chunk.type === 'text-delta') {
      const piece = chunk.payload.text;
      if (piece) textBuffer += piece;
      continue;
    }

    if (chunk.type === 'step-finish') {
      // Flush text accumulated in this step. Tool cards have already been
      // posted as they happened (cards mode) or suppressed (hidden mode),
      // so there's nothing to do for tools here.
      await flushText();
      continue;
    }

    if (chunk.type === 'file') {
      await flushText();
      await postFileAttachment({ chunk, chatThread, logger });
      continue;
    }

    if (chunk.type === 'finish') {
      await flushText();
      resetRunState();
      continue;
    }

    if (chunk.type === 'error') {
      await flushText();
      await postStreamError({ chunk, chatThread, platform, logger, formatError });
      resetRunState();
      continue;
    }

    if (chunk.type === 'abort') {
      // Default (`'flush'`) posts the partial buffered reply; `'discard'` drops
      // it (`resetRunState` clears the buffer) so nothing is posted on abort.
      if (onAbort !== 'discard') {
        await flushText();
      }
      resetRunState();
      continue;
    }

    if (chunk.type === 'tool-call') {
      if (channelToolNames.has(chunk.payload.toolName)) {
        // Post the reply before the channel tool (e.g. a reaction) acts on it.
        await flushText();
        continue;
      }
      const enr = tracker.trackStart({
        toolCallId: chunk.payload.toolCallId,
        toolName: chunk.payload.toolName,
        args: chunk.payload.args,
      });

      // Always flush in-flight text so the per-tool message lands after it.
      await flushText();

      // Skip the eager "Running…" post when a custom `toolDisplayFn` is set
      // — most fns prefer to render once on `result` with the full output
      // and we don't want a leading placeholder card to edit/replace.
      if (toolDisplayFn) {
        toolMessageIds.set(enr.toolCallId, undefined);
        continue;
      }

      if (toolDisplay === 'hidden') continue; // silent, just track

      const running = renderToolEvent({
        kind: 'running',
        toolCallId: enr.toolCallId,
        toolName: enr.toolName,
        displayName: enr.displayName,
        argsSummary: enr.argsSummary,
        args: enr.args,
      });
      if (running != null) {
        const sent = await chatThread.post(running.message);
        toolMessageIds.set(enr.toolCallId, sent?.id);
        await shareRunningCard(chunk.runId, enr.toolCallId, sent?.id);
      } else {
        toolMessageIds.set(enr.toolCallId, undefined);
      }
      continue;
    }

    if (chunk.type === 'tool-result') {
      if (channelToolNames.has(chunk.payload.toolName)) continue;
      const enr = tracker.enrichResult({
        toolCallId: chunk.payload.toolCallId,
        toolName: chunk.payload.toolName,
        args: chunk.payload.args,
        result: chunk.payload.result,
        isError: chunk.payload.isError,
      });
      // Pop any approval-card stash so it doesn't leak across runs.
      const approvalStash = takePendingApproval(enr.toolCallId);
      if (toolDisplay === 'hidden' && !toolDisplayFn) {
        await settleAnsweredCard(approvalStash, enr, !chunk.payload.isError);
        continue;
      }

      // `messageId` falls back to the approval card when the resumed run
      // arrives via the subscription stream without ever firing `tool-call`
      // for this consumer.
      const { own, leftover } = await takeToolCards(chunk.runId, enr.toolCallId);
      const toolMessageId = own ?? leftover;
      const messageId = outcomeCardId(toolMessageId, approvalStash);
      const alsoRetire = own ? leftover : undefined;

      const result = renderToolEvent({
        kind: 'result',
        toolCallId: enr.toolCallId,
        toolName: enr.toolName,
        displayName: enr.displayName,
        argsSummary: enr.argsSummary,
        args: enr.args,
        result: chunk.payload.result,
        resultText: enr.resultText ?? '',
        durationMs: enr.durationMs ?? 0,
        isError: !!chunk.payload.isError,
      });
      if (result != null) {
        await settleOutcome(toolMessageId, messageId, result.message, result.privateTo, approvalStash, alsoRetire);
      }
      continue;
    }

    if (chunk.type === 'tool-error') {
      if (channelToolNames.has(chunk.payload.toolName)) continue;
      const enr = tracker.enrichError({
        toolCallId: chunk.payload.toolCallId,
        toolName: chunk.payload.toolName,
        args: chunk.payload.args,
        error: chunk.payload.error,
      });
      const approvalStash = takePendingApproval(enr.toolCallId);
      if (toolDisplay === 'hidden' && !toolDisplayFn) {
        await settleAnsweredCard(approvalStash, enr, false);
        continue;
      }

      const { own, leftover } = await takeToolCards(chunk.runId, enr.toolCallId);
      const toolMessageId = own ?? leftover;
      const messageId = outcomeCardId(toolMessageId, approvalStash);
      const alsoRetire = own ? leftover : undefined;

      const errored = renderToolEvent({
        kind: 'error',
        toolCallId: enr.toolCallId,
        toolName: enr.toolName,
        displayName: enr.displayName,
        argsSummary: enr.argsSummary,
        args: enr.args,
        error: chunk.payload.error,
        errorText: enr.errorText ?? '',
        durationMs: enr.durationMs ?? 0,
      });
      if (errored != null) {
        await settleOutcome(toolMessageId, messageId, errored.message, errored.privateTo, approvalStash, alsoRetire);
      }
      continue;
    }

    if (chunk.type === 'tool-output-denied') {
      const { toolCallId } = chunk.payload;
      // The click settled the card it answered; never retire that one. A shared entry can still name it
      // when the process that turned its running card into the approval card couldn't clear the entry.
      const answered = takePendingApproval(toolCallId)?.messageId;
      const { own, leftover } = await takeToolCards(chunk.runId, toolCallId);
      if (answered && leftover !== answered) await retireCard(leftover);
      if (!approvalsShown.has(toolCallId) && own !== answered) await retireCard(own);
      continue;
    }

    if (chunk.type === 'tool-call-approval') {
      const enr = tracker.enrichApproval({
        toolCallId: chunk.payload.toolCallId,
        toolName: chunk.payload.toolName,
        args: chunk.payload.args,
      });
      const approvalMessage = renderToolEvent({
        kind: 'approval',
        toolName: enr.toolName,
        displayName: enr.displayName,
        argsSummary: enr.argsSummary,
        args: enr.args,
        toolCallId: enr.toolCallId,
        delegatedToolCallId: chunk.payload.delegatedToolCallId,
      });
      approvalsShown.add(enr.toolCallId);
      const ownRunningCard = toolMessageIds.get(enr.toolCallId);
      // This running card becomes the approval card, so it must not be retired as a leftover.
      if (ownRunningCard) await runningToolCards?.take(chunk.runId, enr.toolCallId);
      const existingMessageId = ownRunningCard ?? getPendingApproval(enr.toolCallId)?.messageId;
      const finalMessageId =
        approvalMessage != null
          ? await editOrPost(existingMessageId, approvalMessage.message, approvalMessage.privateTo)
          : existingMessageId;
      // Stash by toolCallId so the click handler can resume the correct
      // run directly. The persisted-metadata path keys by toolName and
      // collides on parallel same-tool approvals.
      onApprovalPosted(enr.toolCallId, {
        messageId: finalMessageId,
        displayName: enr.displayName,
        argsSummary: enr.argsSummary,
        startedAt: Date.now(),
        runId: chunk.runId,
        delegatedToolCallId: chunk.payload.delegatedToolCallId,
        toolName: enr.toolName,
        args: (enr.args ?? {}) as Record<string, unknown>,
        private: !!finalMessageId && privateIds.has(finalMessageId),
        // A card that replaced a private one answers only to the requester too.
        requesterOnly: !!approvalMessage?.privateTo || (!!finalMessageId && privateIds.has(finalMessageId)),
      });
      continue;
    }

    if (chunk.type === 'tripwire') {
      // retry=true means the agent will retry internally and produce a new
      // response on this same stream, so nothing to post yet.
      if (chunk.payload.retry) continue;
      await flushText();
      await postTripwire({ chunk, chatThread, logger });
      continue;
    }

    // Other chunk types (reasoning-*, start, step-start, etc.) are
    // intentionally ignored — they don't map to a rendered output.
  }

  // Drain whatever's still buffered when the stream ends.
  await flushText();
}
