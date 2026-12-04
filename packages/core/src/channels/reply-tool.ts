import type { SentMessage } from 'chat';
import { z } from 'zod';

import { parseMemoryRequestContext } from '../memory/types';
import type { OutputResult, Processor, ProcessOutputResultArgs, ProcessOutputStreamArgs } from '../processors';
import type { RequestContext } from '../request-context';
import type { ChunkType } from '../stream';
import { createTool } from '../tools';
import type { ChannelToolName } from './chat-tools';
import type { ChatChannelRenderContext } from './output-processor';
import { DEFAULT_LINK_LABEL, NEW_CHANNEL_THREAD_KEY } from './thread-link-processor';
import type { ChannelThreadLinkProcessorOptions } from './thread-link-processor';

export const REPLY_TOOL_NAME = 'reply_in_thread';

/**
 * Which reply carries the session link: `claimed` while that reply is posting,
 * `posted` once it landed. Claimed before any await, so overlapping replies
 * can't both take it; a failed post hands it back to the next reply.
 */
const LINKED_KEY = 'mastra__channelReplyLinked';
type LinkState = 'claimed' | 'posted' | undefined;

const replyInput = z
  .object({
    text: z.string().trim().min(1).max(12_000).describe('The message to post, in markdown.'),
  })
  .strict();

type RenderResolver = (requestContext: RequestContext) => Promise<ChatChannelRenderContext | undefined>;

/**
 * The only way a channel run speaks in reply mode, where the adapter hides reply
 * text. Posting becomes a choice the agent makes, so it stops narrating each
 * step into the thread and can say nothing on purpose.
 *
 * @internal
 */
export interface ChannelReplyOptions {
  /** Finds the chat thread to post to: the run's own, or the one its thread is linked to. */
  resolveRender: RenderResolver;
  /** Link to the thread in the host's web UI, appended to the first reply of a new channel thread. */
  link?: ChannelThreadLinkProcessorOptions;
}

/** @internal */
export function createChannelReplyTool(requestContext: RequestContext, options: ChannelReplyOptions) {
  const { resolveRender } = options;
  return {
    [REPLY_TOOL_NAME]: createTool({
      id: REPLY_TOOL_NAME,
      description:
        'Post a message in this chat thread. Use it for anything the people there should see: a short note that you are starting a longer job, a question you need answered, and the outcome when you finish. Post when you have something new; do not repeat yourself or post that nothing changed. If a turn on this thread ends with plain text and no post, that text is posted for you. To stay quiet, do not call it and end your turn with an empty message.',
      inputSchema: replyInput,
      execute: async (input, context) => {
        const link = claimFirstReplyLink(requestContext, options.link);
        const suffix = link ? `\n\n[${options.link?.label ?? DEFAULT_LINK_LABEL}](${link})` : '';
        // ChannelReplyStreamProcessor may already be streaming this call's text
        // into the thread; finish that post rather than posting it again.
        const toolCallId = context?.agent?.toolCallId;
        const streamed = toolCallId ? replyStreams(requestContext).get(toolCallId) : undefined;
        if (toolCallId) replyStreams(requestContext).delete(toolCallId);
        try {
          if (!streamed || !(await streamed.finish(input.text, suffix))) {
            const render = await resolveRender(requestContext);
            if (!render) throw new Error('This session is no longer linked to a chat thread.');
            await render.chatThread.post({ markdown: `${input.text}${suffix}` });
          }
        } catch (error) {
          if (link) requestContext.set(LINKED_KEY, undefined satisfies LinkState);
          throw error;
        }
        if (link) requestContext.set(LINKED_KEY, 'posted' satisfies LinkState);
        return { posted: true };
      },
    }),
  };
}

/**
 * The session link the first reply of a new session ends with, claimed for
 * this reply. With reply text hidden, the session-link processor's text delta
 * never reaches the thread, so the tool carries the link instead.
 */
function claimFirstReplyLink(
  requestContext: RequestContext,
  link: ChannelThreadLinkProcessorOptions | undefined,
): string | undefined {
  if (!link || !requestContext.get(NEW_CHANNEL_THREAD_KEY) || (requestContext.get(LINKED_KEY) as LinkState)) {
    return undefined;
  }
  const memory = parseMemoryRequestContext(requestContext);
  const url = link.link({ requestContext, threadId: memory?.thread?.id, resourceId: memory?.resourceId });
  if (url) requestContext.set(LINKED_KEY, 'claimed' satisfies LinkState);
  return url;
}

/** Live posts of `reply_in_thread` calls whose text is still streaming in, by tool call id. */
const STREAMS_KEY = 'mastra__channelReplyStreams';

interface ReplyStream {
  /** Show the text decoded from the args so far. */
  update(text: string): void;
  /** End the post with the validated text. Resolves false if the post failed. */
  finish(text: string, suffix: string): Promise<boolean>;
  /** End the post with whatever has been shown, for a call that never ran. */
  close(): Promise<boolean>;
  /** End the post and delete it: a preview of a reply that failed or was posted by another process. */
  discard(): Promise<void>;
}

function replyStreams(requestContext: RequestContext): Map<string, ReplyStream> {
  const stored = requestContext.get(STREAMS_KEY);
  // A request context rebuilt on another process carries this Map serialized as `{}`.
  if (stored instanceof Map) return stored as Map<string, ReplyStream>;
  const streams = new Map<string, ReplyStream>();
  requestContext.set(STREAMS_KEY, streams);
  return streams;
}

/**
 * One streamed post, opened on the first visible text so an abandoned
 * call never leaves an empty message behind.
 */
function openReplyStream({ chatThread, logger }: ChatChannelRenderContext): ReplyStream {
  const queue: string[] = [];
  let sent = '';
  let closed = false;
  let wake: (() => void) | undefined;
  let posted: Promise<SentMessage | undefined> | undefined;

  async function* chunks(): AsyncGenerator<string> {
    while (true) {
      while (queue.length > 0) yield queue.shift()!;
      if (closed) return;
      await new Promise<void>(resolve => (wake = resolve));
    }
  }
  const push = (text: string) => {
    if (!text) return;
    queue.push(text);
    posted ??= chatThread.post(chunks()).then(
      message => message,
      error => {
        logger?.warn('[channels] streamed reply failed; posting it whole', { error });
        return undefined;
      },
    );
    wake?.();
  };

  const end = async () => {
    closed = true;
    wake?.();
    return posted;
  };

  return {
    update(text) {
      const visible = text.trimStart();
      if (!visible.startsWith(sent)) return;
      push(visible.slice(sent.length));
      sent = visible;
    },
    async finish(text, suffix) {
      if (text.startsWith(sent)) push(text.slice(sent.length));
      if (!posted) return false;
      push(suffix);
      return !!(await end());
    },
    async close() {
      return !!(await end());
    },
    async discard() {
      const message = await end();
      try {
        await message?.delete();
      } catch (error) {
        logger?.warn('[channels] could not delete a streamed reply preview', { error });
      }
    },
  };
}

/**
 * Streams a `reply_in_thread` call's `text` into the thread while the model is
 * still writing it, so a long reply appears as it is written instead of all at
 * once when the call completes. The tool finishes the post with the validated
 * text. Runs whose adapter doesn't stream, or that show reply text, are left
 * alone.
 */
export class ChannelReplyStreamProcessor implements Processor {
  readonly id = 'channel-reply-stream';
  readonly #resolveRender: RenderResolver;
  readonly #postsUnsentAnswer: (requestContext: RequestContext) => boolean;

  /**
   * @param postsUnsentAnswer Whether a run that ends without replying gets its
   * final text posted: only runs that came in on a channel whose adapter uses `replyMode`.
   */
  constructor(
    resolveRender: RenderResolver,
    postsUnsentAnswer: (requestContext: RequestContext) => boolean = () => false,
  ) {
    this.#resolveRender = resolveRender;
    this.#postsUnsentAnswer = postsUnsentAnswer;
  }

  async processOutputStream({ part, state, requestContext }: ProcessOutputStreamArgs): Promise<ChunkType> {
    if (!requestContext) return part;
    const args = (state.args ??= {}) as Record<string, string>;
    const called = (state.called ??= {}) as Record<string, true>;
    if (part.type === 'tool-call-input-streaming-start' && part.payload.toolName === REPLY_TOOL_NAME) {
      // Resolve the thread the same way the tool does, so a run started from
      // the web UI or woken by a signal streams too, not only a channel-started one.
      const render = await this.#resolveRender(requestContext);
      // A static adapter (`streaming: false`) posts each reply whole, so the tool does too.
      if (render?.textDisplay !== 'hidden' || !render.streaming?.enabled) return part;
      args[part.payload.toolCallId] = '';
      replyStreams(requestContext).set(part.payload.toolCallId, openReplyStream(render));
    } else if (part.type === 'tool-call-delta' && part.payload.toolCallId in args) {
      const json = (args[part.payload.toolCallId] += part.payload.argsTextDelta);
      const text = partialStringField(json, 'text');
      if (text !== undefined) replyStreams(requestContext).get(part.payload.toolCallId)?.update(text);
    } else if ((part.type === 'tool-error' || part.type === 'tool-result') && part.payload.toolCallId in args) {
      // A tool that finished this post took it out of the run's streams. One still here is a
      // preview: its call failed, or ran on another process, which posted the reply whole.
      delete args[part.payload.toolCallId];
      delete called[part.payload.toolCallId];
      await discardStream(requestContext, part.payload.toolCallId);
    } else if (part.type === 'tool-call' && part.payload.toolCallId in args) {
      called[part.payload.toolCallId] = true;
    } else if (part.type === 'step-finish') {
      // A durable tool step runs its result through the output processors on the process
      // that ran it, so a call that ran on another process never reaches the branch above.
      // By the step's end its reply was posted, or failed, there; what is left is a preview.
      // On one process the tool has already taken its stream out of the run's streams.
      for (const toolCallId of Object.keys(called)) {
        delete args[toolCallId];
        delete called[toolCallId];
        await discardStream(requestContext, toolCallId);
      }
    } else if (RUN_END.has(part.type)) {
      // A call the model finished writing ran, or is held, elsewhere: its post is a preview.
      // One it never finished will not run, so its post keeps the text shown so far.
      for (const toolCallId of Object.keys(args)) {
        if (called[toolCallId]) await discardStream(requestContext, toolCallId);
        else await closeStream(requestContext, toolCallId);
      }
      state.args = {};
      state.called = {};
    }
    return part;
  }

  /**
   * Models sometimes end a turn with a plain-text answer instead of posting it
   * with `reply_in_thread`, so the thread never hears back. Once a run has
   * finished, post that text unless the thread already has it.
   *
   * Decided once per run from the run's steps, on the process that finishes it.
   * The chunks are no basis: on the evented engine the answer's text and the
   * run's finish reach different processes (COR-1694).
   */
  async processOutputResult({ messageList, result, requestContext }: ProcessOutputResultArgs) {
    if (!requestContext || NOT_ANSWERED.has(result.finishReason)) return messageList;
    const { text, replies } = runEnding(result.steps);
    if (!text || !this.#postsUnsentAnswer(requestContext)) return messageList;
    const render = await this.#resolveRender(requestContext);
    if (render?.textDisplay !== 'hidden') return messageList;
    const posted = replies.filter(reply => reply.thread === undefined || reply.thread === render.chatThread.id);
    if (
      posted.length &&
      restates(
        text,
        posted.map(reply => reply.text),
      )
    )
      return messageList;
    try {
      await render.chatThread.post({ markdown: text });
    } catch (error) {
      render.logger?.warn('[channels] could not post the unsent answer', { error });
    }
    return messageList;
  }
}

const EMPTY_MESSAGE = '<empty_message>';

/** The channel tool a model falls back to for posting when `reply_in_thread` fails. */
const POST_TOOL_NAME: ChannelToolName = 'postMessage';

/** Ways a run ends without an answer to post. A suspended run posts when it finishes. */
const NOT_ANSWERED = new Set(['error', 'aborted', 'tripwire', 'suspended']);

/** A post the run made: `reply_in_thread` always posts to the run's thread, `postMessage` names one. */
type PostedReply = { text: string; thread?: string };

/**
 * The text a run ended its turn with, and the replies it posted. The ending is posted
 * unless it restates a reply in the run's thread: a sign-off after the answer stays
 * out; an answer written after a progress note goes in, wherever the note came.
 * Only a call whose result says it posted counts as a reply. A call the tool refused
 * records an error result, and one whose post failed records a tool error.
 */
function runEnding(steps: OutputResult['steps']): { text?: string; replies: PostedReply[] } {
  const replies: PostedReply[] = [];
  let ending = '';
  for (const step of steps) {
    ending = '';
    const inputs = new Map<string, unknown>();
    for (const part of step.content ?? []) {
      if (part.type === 'text') {
        ending += part.text;
      } else if (part.type === 'tool-call') {
        ending = '';
        inputs.set(part.toolCallId, part.input);
      } else if (part.type === 'tool-result') {
        const reply = postedReply(part.toolName, inputs.get(part.toolCallId), part.output);
        if (reply) replies.push(reply);
      }
    }
  }
  const text = ending.trim();
  return { text: text && text !== EMPTY_MESSAGE ? text : undefined, replies };
}

/** A tool result as the model saw it, `{ type: 'json', value }` on every engine. */
function postedReply(toolName: string, input: unknown, output: unknown): PostedReply | undefined {
  const { type, value } = (output ?? {}) as { type?: unknown; value?: { posted?: unknown; threadId?: unknown } };
  if (type !== 'json') return undefined;
  if (toolName === REPLY_TOOL_NAME && value?.posted === true) {
    return { text: String((input as { text?: unknown } | undefined)?.text ?? '') };
  }
  if (toolName === POST_TOOL_NAME && typeof value?.threadId === 'string') {
    const message = (input as { message?: unknown } | undefined)?.message;
    const { markdown, raw } = (message ?? {}) as { markdown?: unknown; raw?: unknown };
    return { text: String(typeof message === 'string' ? message : (markdown ?? raw ?? '')), thread: value.threadId };
  }
  return undefined;
}

/**
 * Whether a run's ending repeats its posted replies rather than adding to them: it is
 * shorter than the last one, like "Done — I posted the write-up", or most of its words
 * are already in them. Live, endings longer than the answer they repeated shared 67–86%
 * of their words with it; new answers after a progress note shared under 10%.
 */
function restates(text: string, posted: string[]): boolean {
  if (text.length <= posted.at(-1)!.trim().length) return true;
  const words = distinctWords(text);
  const postedWords = distinctWords(posted.join('\n'));
  let shared = 0;
  for (const word of words) if (postedWords.has(word)) shared++;
  return shared >= words.size / 2;
}

function distinctWords(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

/** Chunks after which no `reply_in_thread` call of this run will still execute. */
const RUN_END = new Set<string>(['finish', 'abort', 'error', 'tripwire']);

/**
 * Ends a streamed post whose call will never reach `execute`, keeping the text
 * shown so far, so the platform isn't left with a message that never finishes.
 */
async function closeStream(requestContext: RequestContext, toolCallId: string): Promise<void> {
  const streams = replyStreams(requestContext);
  const stream = streams.get(toolCallId);
  if (!stream) return;
  streams.delete(toolCallId);
  await stream.close();
}

/** Deletes a streamed post that is only a preview of a reply posted, or failed, elsewhere. */
async function discardStream(requestContext: RequestContext, toolCallId: string): Promise<void> {
  const streams = replyStreams(requestContext);
  const stream = streams.get(toolCallId);
  streams.delete(toolCallId);
  await stream?.discard();
}

const ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

/** The decoded value of a top-level string field in JSON that may still be cut off mid-string. */
export function partialStringField(json: string, field: string): string | undefined {
  const start = new RegExp(`"${field}"\\s*:\\s*"`).exec(json);
  if (!start) return undefined;
  let out = '';
  for (let i = start.index + start[0].length; i < json.length; i++) {
    const ch = json[i]!;
    if (ch === '"') return out;
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = json[i + 1];
    if (next === undefined) return out;
    if (next === 'u') {
      const hex = json.slice(i + 2, i + 6);
      if (hex.length < 4) return out;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 5;
    } else {
      out += ESCAPES[next] ?? next;
      i += 1;
    }
  }
  return out;
}
