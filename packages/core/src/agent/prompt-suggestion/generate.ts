import { MastraLLMVNext } from '../../llm/model/model.loop';
import type { MastraLanguageModel, WidenedMastraModelConfig } from '../../llm/model/shared.types';
import type { MastraMemory } from '../../memory/memory';
import { resolveObservabilityContext } from '../../observability/context-factory';
import type { TracingContext } from '../../observability/types';
import type { RequestContext } from '../../request-context';
import { resolveDynamicArgument } from '../../utils/dynamic-argument';
import type { Agent } from '../agent';
import { MessageList } from '../message-list';
import { DEFAULT_PROMPT_SUGGESTION_INSTRUCTIONS } from './instructions';
import { lookupIdOf, promptSuggestionProviderOptions, resolveAutoPromptSuggestionModel } from './model';
import type { ResolvedPromptSuggestionModel } from './model';
import { sanitizePromptSuggestion } from './sanitize';
import { buildPromptSuggestionTranscript } from './transcript';
import type { PromptSuggestionTranscript } from './transcript';
import type { PromptSuggestion, PromptSuggestionsConfig } from './types';

const DEFAULT_LAST_TURNS = 12;
const DEFAULT_MAX_LENGTH = 200;
// Room for the few models whose thinking can't be switched off, plus a one-line answer.
const MAX_OUTPUT_TOKENS = 1_024;
/** A suggestion arriving later than this is no longer worth showing, so its model call is aborted. */
export const PROMPT_SUGGESTION_TIMEOUT_MS = 20_000;

export interface SuggestNextPromptAfterRunOptions {
  config: PromptSuggestionsConfig;
  memory: MastraMemory;
  threadId: string;
  resourceId: string;
  requestContext: RequestContext;
  /** Model the run used, which `'auto'` picks from. Defaults to the agent's own. */
  runModel?: MastraLanguageModel;
  /** Parents the suggestion's model call to the run's span, so its usage is counted with the run's. */
  tracingContext?: TracingContext;
  /** Aborted when a new run starts on the thread. */
  abortSignal: AbortSignal;
  publish: (suggestion: PromptSuggestion) => Promise<void>;
}

/** What a suggestion reads from its agent. A `Pick`, so an agent of any generics fits. */
type SuggestingAgent = Pick<
  Agent,
  'id' | 'name' | '__getLogger' | 'getDescription' | 'getMastraInstance' | 'getModel' | 'getLLM'
>;

type GenerateOptions = Pick<
  SuggestNextPromptAfterRunOptions,
  'config' | 'memory' | 'threadId' | 'resourceId' | 'requestContext' | 'runModel' | 'tracingContext' | 'abortSignal'
>;

function isAuto(model: 'auto' | WidenedMastraModelConfig): model is 'auto' {
  return model === 'auto';
}

async function resolveModel(
  agent: SuggestingAgent,
  { model }: PromptSuggestionsConfig,
  requestContext: RequestContext,
  runModel: MastraLanguageModel | undefined,
): Promise<ResolvedPromptSuggestionModel> {
  const configured: 'auto' | WidenedMastraModelConfig | undefined =
    model && (await resolveDynamicArgument(model, { requestContext, mastra: agent.getMastraInstance() }));
  if (!configured || isAuto(configured)) {
    return resolveAutoPromptSuggestionModel(runModel ?? (await agent.getModel({ requestContext })));
  }
  return { model: configured, lookupId: lookupIdOf(configured) };
}

async function callModel(
  agent: SuggestingAgent,
  { config, requestContext, runModel, tracingContext, abortSignal }: GenerateOptions,
  transcript: PromptSuggestionTranscript,
): Promise<PromptSuggestion | null> {
  const resolved = await resolveModel(agent, config, requestContext, runModel);
  const llm = await agent.getLLM({ requestContext, model: resolved.model });
  // `getLLM` builds a `MastraLLMVNext` exactly when the model is AI SDK v5 or later.
  if (!(llm instanceof MastraLLMVNext)) {
    agent.__getLogger().debug('Prompt suggestions need an AI SDK v5 or later model', { agent: agent.name });
    return null;
  }

  const instructions =
    (config.instructions &&
      (await resolveDynamicArgument(config.instructions, { requestContext, mastra: agent.getMastraInstance() }))) ||
    DEFAULT_PROMPT_SUGGESTION_INSTRUCTIONS;
  const description = agent.getDescription();
  const userContent = [
    description ? `The assistant is ${agent.name}: ${description}` : undefined,
    `<conversation>\n${transcript.text}\n</conversation>`,
    "Write the user's next message.",
  ]
    .filter(Boolean)
    .join('\n\n');
  const messageList = new MessageList()
    .add([{ role: 'system', content: instructions }], 'system')
    .add([{ role: 'user', content: userContent }], 'input');

  const result = llm.stream({
    methodType: 'generate',
    requestContext,
    ...resolveObservabilityContext({ tracingContext }),
    messageList,
    agentId: agent.id,
    agentName: agent.name,
    resultType: 'prompt_suggestion',
    modelSettings: { maxOutputTokens: MAX_OUTPUT_TOKENS },
    providerOptions: config.providerOptions ?? promptSuggestionProviderOptions(resolved.lookupId),
    options: { abortSignal },
  });
  const text = await result.text;
  if (abortSignal.aborted) return null;

  const suggestion = sanitizePromptSuggestion(text, config.maxLength ?? DEFAULT_MAX_LENGTH);
  return suggestion ? { text: suggestion, afterMessageId: transcript.afterMessageId } : null;
}

/**
 * Predicts the user's next message in a thread from its stored conversation. Returns `null` when the
 * thread isn't waiting on the user, the model has no clear prediction, or the call fails or is aborted.
 */
async function generatePromptSuggestion(
  agent: SuggestingAgent,
  options: GenerateOptions,
): Promise<PromptSuggestion | null> {
  const { config, memory, threadId, resourceId, abortSignal } = options;
  try {
    const thread = await memory.getThreadById({ threadId });
    if (!thread || thread.resourceId !== resourceId) return null;

    const lastTurns = Math.max(config.lastTurns ?? DEFAULT_LAST_TURNS, 1);
    // A turn with tool calls is stored as several messages, so read more than `lastTurns`.
    const perPage = Math.min(lastTurns * 4, 100);
    const { messages } = await memory.recall({
      threadId,
      resourceId,
      page: 0,
      perPage,
      orderBy: { field: 'createdAt', direction: 'DESC' },
      // An agent-controller session stores what the user typed as `user` signals, so keep those.
      hideSignals: ['state', 'reactive', 'notification', 'system-reminder'],
    });
    // `Memory` returns a page in time order whichever way it read it; a plain store returns it as asked.
    const oldestFirst = [...messages].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    const transcript = buildPromptSuggestionTranscript(oldestFirst, lastTurns, {
      // A full page may start mid-thread, after the user's message of a long turn.
      startsThread: messages.length < perPage,
    });
    if (!transcript) return null;

    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), PROMPT_SUGGESTION_TIMEOUT_MS);
    try {
      return await callModel(
        agent,
        { ...options, abortSignal: AbortSignal.any([abortSignal, timeout.signal]) },
        transcript,
      );
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    if (!abortSignal.aborted) {
      agent.__getLogger().warn('Failed to suggest a next prompt', { agent: agent.name, threadId, error });
    }
    return null;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A copy of a thread's metadata with `mastra.promptSuggestion` set, keeping the other `mastra` keys. */
export function setThreadPromptSuggestion(
  threadMetadata: Record<string, unknown> | undefined,
  promptSuggestion: PromptSuggestion,
): Record<string, unknown> {
  const existing = threadMetadata ?? {};
  const existingMastra = isPlainObject(existing.mastra) ? existing.mastra : {};
  return { ...existing, mastra: { ...existingMastra, promptSuggestion } };
}

/**
 * Predicts the user's next message once a run has ended, saves it as
 * `thread.metadata.mastra.promptSuggestion` and pushes it to thread subscribers. Never throws: every
 * failure is logged. Shared by `Agent` and `DurableAgent`.
 */
export async function suggestNextPromptAfterRun(
  agent: SuggestingAgent,
  options: SuggestNextPromptAfterRunOptions,
): Promise<void> {
  const { memory, threadId, resourceId, publish } = options;
  const suggestion = await generatePromptSuggestion(agent, options);
  if (!suggestion) return;

  try {
    const saved = await memory.updateThreadMetadata({
      threadId,
      resourceId,
      update: thread => setThreadPromptSuggestion(thread.metadata, suggestion),
    });
    // The thread was deleted while the suggestion was generating.
    if (!saved) return;
  } catch (error) {
    agent.__getLogger().warn('Failed to save the prompt suggestion', { agent: agent.name, threadId, error });
    return;
  }

  try {
    await publish(suggestion);
  } catch (error) {
    agent.__getLogger().warn('Failed to publish the prompt suggestion', { agent: agent.name, threadId, error });
  }
}
