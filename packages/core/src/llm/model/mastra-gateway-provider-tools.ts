import { ErrorCategory, ErrorDomain, MastraError } from '../../error';
import type { WebSearchProviderToolId } from '../../tools/builtin/web-search';

export const OPENROUTER_WEB_SEARCH_TOOL_ID = 'openrouter.web_search';

const MASTRA_GATEWAY_CHAT_MODEL = Symbol.for('mastra.gateway.chatModel');

/**
 * Marks a model whose requests go to the Mastra gateway's chat endpoint. Such a model reports
 * `openrouter` as its provider, so the mark is how callers know its tools are gateway tools.
 */
export function markMastraGatewayChatModel<T extends object>(model: T): T {
  Object.defineProperty(model, MASTRA_GATEWAY_CHAT_MODEL, { value: true });
  return model;
}

export function isMastraGatewayChatModel(model: unknown): boolean {
  return (
    typeof model === 'object' &&
    model !== null &&
    (model as { [MASTRA_GATEWAY_CHAT_MODEL]?: unknown })[MASTRA_GATEWAY_CHAT_MODEL] === true
  );
}

// Keyed by the union so a new webSearchTool provider fails to compile until it is listed here.
const NATIVE_WEB_SEARCH_TOOL_IDS: Record<WebSearchProviderToolId, true> = {
  'openai.web_search': true,
  'anthropic.web_search_20250305': true,
  'google.google_search': true,
  'xai.web_search': true,
};

type GatewayTool = { type: string; id?: string; args?: Record<string, unknown> };

/** Default native search has the same behavior as the gateway's portable search. */
export function isDefaultGatewayWebSearchTool(tool: GatewayTool): boolean {
  return (
    !!tool.id &&
    (tool.id in NATIVE_WEB_SEARCH_TOOL_IDS || tool.id === OPENROUTER_WEB_SEARCH_TOOL_ID) &&
    Object.keys(tool.args ?? {}).length === 0
  );
}

/**
 * The Mastra gateway's chat endpoint only runs `openrouter:*` server tools. Another provider's
 * native tool is rejected with a 400 (OpenAI, xAI models) or dropped without an error (Anthropic,
 * Google models), so the model silently loses the tool.
 *
 * A native web search tool with no arguments is swapped for the gateway's web search, which works
 * for every tool-calling model. Any other native tool fails here with an actionable message.
 */
export function prepareToolsForMastraGateway<T extends { tools?: GatewayTool[] }>(options: T, routerId: string): T {
  // Tools normally arrive as `provider-defined`; `provider` is the AI SDK 6 spelling of the same tool.
  const isProviderTool = (tool: GatewayTool): tool is GatewayTool & { id: string } =>
    tool.type === 'provider-defined' || tool.type === 'provider';

  if (!options.tools?.some(isProviderTool)) {
    return options;
  }

  const tools = options.tools.map(tool => {
    if (!isProviderTool(tool)) {
      return tool;
    }
    const { id } = tool;
    if (id.startsWith('openrouter.')) {
      return tool;
    }

    const isWebSearch = id in NATIVE_WEB_SEARCH_TOOL_IDS;
    if (isDefaultGatewayWebSearchTool(tool)) {
      return { ...tool, id: OPENROUTER_WEB_SEARCH_TOOL_ID };
    }

    throw new MastraError({
      id: 'MASTRA_GATEWAY_UNSUPPORTED_PROVIDER_TOOL',
      domain: ErrorDomain.LLM,
      category: ErrorCategory.USER,
      details: { toolId: id, model: routerId },
      text:
        `The provider tool "${id}" cannot be used with "${routerId}". The Mastra gateway only runs its own server tools. ` +
        (isWebSearch
          ? `Its web search does not accept "${id}" options: use webSearchTool from @mastra/core/tools, or call the provider directly to keep them.`
          : `Call the provider directly to use this tool.`),
    });
  });

  return { ...options, tools };
}
