import type { MastraLLMV1 } from '../../llm/model/model';
import { MastraLLMVNext } from '../../llm/model/model.loop';
import type { MastraModelConfig } from '../../llm/model/shared.types';
import type { IMastraLogger } from '../../logger';
import type { Mastra } from '../../mastra';
import type { MastraMemory } from '../../memory/memory';
import { getThreadOMMetadata, setThreadPromptSuggestion } from '../../memory/types';
import type { StorageThreadType } from '../../memory/types';
import { resolveObservabilityContext } from '../../observability/context-factory';
import { RequestContext } from '../../request-context';
import type { DynamicArgument } from '../../types';
import { resolveDynamicArgument } from '../../utils/dynamic-argument';
import { MessageList } from '../message-list';
import type { MastraDBMessage } from '../message-list';
import { DEFAULT_PROMPT_SUGGESTION_INSTRUCTIONS } from './instructions';
import { lookupIdOf, promptSuggestionProviderOptions, resolveAutoPromptSuggestionModel } from './model';
import type { ResolvedPromptSuggestionModel } from './model';
import { sanitizePromptSuggestion } from './sanitize';
import { buildPromptSuggestionTranscript } from './transcript';
import type { PromptSuggestionTranscript } from './transcript';
import type { PromptSuggestion, PromptSuggestionsConfig } from './types';

const DEFAULT_MAX_MESSAGES = 12;
const DEFAULT_MAX_LENGTH = 200;
// Room for the few models whose thinking can't be switched off, plus a one-line answer.
const MAX_OUTPUT_TOKENS = 1_024;
/** A suggestion arriving later than this is no longer worth showing, so its model call is aborted. */
export const PROMPT_SUGGESTION_TIMEOUT_MS = 20_000;

/** What the generator needs from the agent it suggests for. */
export interface PromptSuggestionHost {
  id: string;
  name: string;
  description?: string;
  config: PromptSuggestionsConfig<any>;
  mastra?: Mastra;
  logger: IMastraLogger;
  getMemory(requestContext: RequestContext): Promise<MastraMemory | undefined>;
  getModel(requestContext: RequestContext): Promise<unknown>;
  getLLM(requestContext: RequestContext, model?: MastraModelConfig): Promise<MastraLLMV1 | MastraLLMVNext>;
}

export interface GeneratePromptSuggestionOptions {
  /** Thread whose conversation the suggestion continues. */
  threadId: string;
  /** Owner of the thread. When given, a thread owned by another resource gets no suggestion. */
  resourceId?: string;
  requestContext?: RequestContext;
  /** Stops the model call. */
  abortSignal?: AbortSignal;
}

function currentTaskOf(thread: StorageThreadType): string | undefined {
  return getThreadOMMetadata(thread.metadata)?.currentTask?.trim() || undefined;
}

function buildUserContent(
  host: PromptSuggestionHost,
  thread: StorageThreadType,
  transcript: PromptSuggestionTranscript,
) {
  const about = host.description ? `The assistant is ${host.name}: ${host.description}` : undefined;
  const task = currentTaskOf(thread);
  return [
    about,
    task ? `Current task: ${task}` : undefined,
    `<conversation>\n${transcript.text}\n</conversation>`,
    "Write the user's next message.",
  ]
    .filter(Boolean)
    .join('\n\n');
}

async function resolveModel(
  host: PromptSuggestionHost,
  requestContext: RequestContext,
): Promise<ResolvedPromptSuggestionModel> {
  // Read as `unknown`: a union of 'auto' and every model ID is too large for the compiler to narrow.
  const setting = host.config.model as DynamicArgument<unknown> | undefined;
  const configured =
    setting === undefined ? 'auto' : await resolveDynamicArgument(setting, { requestContext, mastra: host.mastra });
  if (configured !== 'auto') {
    return { model: configured as MastraModelConfig, lookupId: lookupIdOf(configured) };
  }
  return resolveAutoPromptSuggestionModel(await host.getModel(requestContext));
}

async function callModel(
  host: PromptSuggestionHost,
  args: {
    thread: StorageThreadType;
    transcript: PromptSuggestionTranscript;
    requestContext: RequestContext;
    abortSignal: AbortSignal;
  },
): Promise<PromptSuggestion | null> {
  const { thread, transcript, requestContext, abortSignal } = args;
  const resolved = await resolveModel(host, requestContext);
  const llm = await host.getLLM(requestContext, resolved.model);
  // `getLLM` builds a `MastraLLMVNext` exactly when the model is AI SDK v5 or later.
  if (!(llm instanceof MastraLLMVNext)) {
    host.logger.debug('Prompt suggestions need an AI SDK v5 or later model', { agent: host.name });
    return null;
  }

  const instructions = host.config.instructions
    ? await resolveDynamicArgument(host.config.instructions, { requestContext, mastra: host.mastra })
    : DEFAULT_PROMPT_SUGGESTION_INSTRUCTIONS;
  if (abortSignal.aborted) return null;
  const messageList = new MessageList()
    .add([{ role: 'system', content: instructions || DEFAULT_PROMPT_SUGGESTION_INSTRUCTIONS }], 'system')
    .add([{ role: 'user', content: buildUserContent(host, thread, transcript) }], 'input');

  const result = llm.stream({
    methodType: 'generate',
    requestContext,
    ...resolveObservabilityContext({}),
    messageList,
    agentId: host.id,
    agentName: host.name,
    resultType: 'prompt_suggestion',
    modelSettings: { maxOutputTokens: MAX_OUTPUT_TOKENS },
    providerOptions: host.config.providerOptions ?? promptSuggestionProviderOptions(resolved.lookupId),
    options: { abortSignal },
  });
  const text = await result.text;
  if (abortSignal.aborted) return null;

  const suggestion = sanitizePromptSuggestion(text, host.config.maxLength ?? DEFAULT_MAX_LENGTH);
  return suggestion ? { text: suggestion, afterMessageId: transcript.afterMessageId } : null;
}

/**
 * A newest-first page of messages, oldest first. `Memory` already returns a page in time order
 * whichever way it read it, while a plain store returns it in the order asked for.
 */
function oldestFirst(messages: MastraDBMessage[]): MastraDBMessage[] {
  const first = messages[0];
  const last = messages.at(-1);
  if (!first || !last) return messages;
  return new Date(first.createdAt).getTime() > new Date(last.createdAt).getTime() ? [...messages].reverse() : messages;
}

/**
 * Predicts the user's next message in a thread from its stored conversation. Returns `null` when the
 * thread isn't waiting on the user, the model has no clear prediction, or the call fails or is aborted.
 */
export async function generatePromptSuggestion(
  host: PromptSuggestionHost,
  { threadId, resourceId, requestContext = new RequestContext(), abortSignal }: GeneratePromptSuggestionOptions,
): Promise<PromptSuggestion | null> {
  try {
    const memory = await host.getMemory(requestContext);
    if (!memory || abortSignal?.aborted) return null;
    const thread = await memory.getThreadById({ threadId });
    if (!thread || (resourceId && thread.resourceId !== resourceId)) return null;

    const maxTurns = host.config.maxMessages ?? DEFAULT_MAX_MESSAGES;
    // A turn with tool calls is stored as several messages, so read more than `maxMessages`.
    const perPage = Math.min(Math.max(maxTurns, 1) * 4, 100);
    const { messages } = await memory.recall({
      threadId,
      resourceId: thread.resourceId,
      page: 0,
      perPage,
      orderBy: { field: 'createdAt', direction: 'DESC' },
      // An agent-controller session stores what the user typed as `user` signals, so keep those.
      hideSignals: ['state', 'reactive', 'notification', 'system-reminder'],
    });
    const transcript = buildPromptSuggestionTranscript(oldestFirst(messages), maxTurns, {
      // A full page may start mid-thread, after the user's message of a long turn.
      startsThread: messages.length < perPage,
    });
    if (!transcript || abortSignal?.aborted) return null;

    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), PROMPT_SUGGESTION_TIMEOUT_MS);
    try {
      return await callModel(host, {
        thread,
        transcript,
        requestContext,
        abortSignal: abortSignal ? AbortSignal.any([abortSignal, timeout.signal]) : timeout.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    if (!abortSignal?.aborted) {
      host.logger.warn('Failed to suggest a next prompt', { agent: host.name, threadId, error });
    }
    return null;
  }
}

export interface SuggestNextPromptAfterRunOptions {
  memory: MastraMemory;
  threadId: string;
  resourceId: string;
  requestContext: RequestContext;
  /** Pushes the saved suggestion to the thread's live subscribers. */
  publish: (suggestion: PromptSuggestion) => Promise<void>;
  /** The run's `memory.onPromptSuggestion` callback. */
  onPromptSuggestion?: (suggestion: PromptSuggestion) => void | Promise<void>;
  /** The run's abort signal. An abort that reaches it stops the suggestion. */
  abortSignal?: AbortSignal;
}

/**
 * Predicts the user's next message once a run has ended, saves it as
 * `thread.metadata.mastra.promptSuggestion`, pushes it to thread subscribers and calls the run's
 * `onPromptSuggestion`. Never throws: every failure is logged. Shared by `Agent` and `DurableAgent`.
 */
export async function suggestNextPromptAfterRun(
  host: PromptSuggestionHost,
  {
    memory,
    threadId,
    resourceId,
    requestContext,
    publish,
    onPromptSuggestion,
    abortSignal,
  }: SuggestNextPromptAfterRunOptions,
): Promise<PromptSuggestion | null> {
  const suggestion = await generatePromptSuggestion(host, { threadId, resourceId, requestContext, abortSignal });
  if (!suggestion) return null;

  try {
    const saved = await memory.updateThreadMetadata({
      threadId,
      resourceId,
      update: thread => setThreadPromptSuggestion(thread.metadata, suggestion),
    });
    // The thread was deleted while the suggestion was generating.
    if (!saved) return null;
  } catch (error) {
    host.logger.warn('Failed to save the prompt suggestion', { agent: host.name, threadId, error });
    return null;
  }

  try {
    await publish(suggestion);
  } catch (error) {
    host.logger.warn('Failed to publish the prompt suggestion', { agent: host.name, threadId, error });
  }

  try {
    await onPromptSuggestion?.(suggestion);
  } catch (error) {
    host.logger.warn('Error in onPromptSuggestion callback', { agent: host.name, threadId, error });
  }
  return suggestion;
}
