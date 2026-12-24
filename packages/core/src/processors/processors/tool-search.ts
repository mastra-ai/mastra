import { z } from 'zod/v4';
import { parseMemoryRequestContext } from '../../memory/types';
import { MASTRA_THREAD_ID_KEY } from '../../request-context';
import type { RequestContext } from '../../request-context';
import { createTool } from '../../tools';
import type { Tool } from '../../tools';
import { BM25Index, tokenize } from '../../workspace/search/bm25';
import type { TokenizeOptions } from '../../workspace/search/bm25';
import type { ProcessInputStepArgs, Processor } from '../index';
import type { LoadedToolStore, LoadedToolStoreContext } from './tool-search-stores';
import { LegacyMapLoadedToolStore, ContextLoadedToolStore, deriveLoadedNamesFromMessages } from './tool-search-stores';

export type ToolSearchFilterPhase = 'search' | 'load' | 'active';

export type ToolSearchFilterArgs = {
  /** The resolved tool id. */
  toolName: string;
  tool: Tool<any, any>;
  requestContext?: RequestContext;
  phase: ToolSearchFilterPhase;
};

/**
 * Configuration options for ToolSearchProcessor
 */
export interface ToolSearchProcessorOptions {
  /**
   * All tools that can be searched and loaded dynamically.
   * These tools are not immediately available - they must be discovered via search and loaded on demand.
   */
  tools: Record<string, Tool<any, any>>;

  /**
   * Also make the tools the agent resolved for this request (`args.tools`)
   * searchable instead of sending them to the model upfront.
   *
   * Tools resolved per request — MCP tools that need the caller's auth token,
   * or anything returned by a dynamic `tools` function — cannot be listed in the
   * constructor, so by default they bypass search entirely and occupy prompt
   * space on every turn. With this enabled they are indexed for the duration of
   * the request and withheld from the prompt until the model loads them, which
   * is the same token saving static tools already get.
   *
   * The meta-tools (`search_tools` / `load_tool`) are never withheld.
   *
   * @default false
   */
  includeResolvedTools?: boolean;

  /**
   * Inject the available-tool catalog (name + short description) into the system
   * prompt so the model can skip the `search_tools` turn and go straight to
   * `load_tool` -> use. This collapses the default `search -> load -> use`
   * (3 turns) into `load -> use` (2 turns).
   *
   * This is a trade-off: listing the catalog costs tokens on every turn in
   * exchange for removing a discovery round-trip. It is a net win only when the
   * tool set is small or medium; for very large catalogs keyword `search_tools`
   * remains preferable, so this stays opt-in. `search_tools` is still exposed
   * when this is enabled, as a fallback for keyword rediscovery.
   *
   * Injected entries respect the `filter` hook (phase `'search'`), so tools the
   * current request may not use are not advertised.
   *
   * @default false
   */
  injectCatalog?: boolean;

  /**
   * Configuration for the search behavior
   */
  search?: {
    /**
     * Maximum number of tools to return in search results
     * @default 5
     */
    topK?: number;

    /**
     * Minimum relevance score for including a tool in search results.
     * Scores are raw BM25 relevance plus name-match boosts (+5 exact ID term,
     * +2 ID substring), are not normalized, and can exceed 1. Scores depend on
     * the tool catalog, so thresholds may not carry over between tool sets.
     * Tools scoring less than or equal to this value are excluded. Small values
     * such as 0 to 0.5 require some term overlap.
     * @default 0
     */
    minScore?: number;

    /**
     * When true, tools returned by `search_tools` are activated immediately as a
     * side effect of the search — there is no separate `load_tool` step and the
     * `load_tool` meta-tool is not exposed. The discovered tools become available
     * on the model's next step.
     *
     * This collapses the `search -> load -> use` flow into a single
     * `search -> use` flow, mirroring native provider tool-search features that
     * auto-expand the discovered tool references. Discovery stays model-driven;
     * only the explicit load decision is removed.
     *
     * Because every match is activated, keep `topK` conservative in this mode.
     * @default false
     */
    autoLoad?: boolean;
  };

  /**
   * Where loaded-tool state lives. The `'context'` store is opt-in.
   *
   * - `'in-memory'` (default): the original behavior — loaded state lives in an
   *   in-memory `Map<threadId, Set>` with TTL cleanup (see `ttl`). Lost on restart;
   *   anonymous requests share a `'default'` entry.
   * - `'context'`: derived from the conversation messages. A tool is loaded iff a
   *   prior `search_tools`/`load_tool` result naming it is still present in the
   *   conversation. Works without memory, but the loaded set then lasts only for the
   *   current process and only for requests with a real thread ID — anonymous requests
   *   retain nothing between calls unless the caller resends the relevant messages.
   *   Survives a restart whenever the messages are available again: Agent memory with
   *   message history, or the caller resending the conversation. De-loads automatically
   *   when the result block is no longer present in the messages — parity with native
   *   provider tool-search.
   *
   * @default 'in-memory'
   */
  storage?: 'in-memory' | 'context';

  /**
   * Time-to-live for in-memory thread state, in milliseconds. Only applies to the
   * default `storage: 'in-memory'` store. After this duration of inactivity, thread
   * state is eligible for cleanup. Set to 0 to disable cleanup.
   *
   * Ignored for `storage: 'context'`.
   *
   * @default 3600000 (1 hour)
   */
  ttl?: number;

  /**
   * Optional request-aware hook for filtering tools during search, load, and active tool injection.
   * Return false to hide or block a tool for the current request.
   */
  filter?: (args: ToolSearchFilterArgs) => boolean | Promise<boolean>;
}

/**
 * Search result with ranking score
 */
interface SearchResult {
  name: string;
  description: string;
  score: number;
}

/**
 * Tokenization options tuned for tool names and descriptions.
 * Splits on underscores, hyphens, and punctuation (common in tool IDs).
 * No stopwords filtering since tool descriptions are short.
 */
const TOOL_SEARCH_TOKENIZE_OPTIONS: TokenizeOptions = {
  lowercase: true,
  removePunctuation: false,
  minLength: 2,
  stopwords: new Set(),
  splitPattern: /[\s\-_.,;:!?()[\]{}'"]+/,
};

/**
 * Processor that enables dynamic tool discovery and loading.
 *
 * Instead of providing all tools to the agent upfront, this processor:
 * 1. Gives the agent two meta-tools: search_tools and load_tool
 * 2. Agent searches for relevant tools using keywords
 * 3. Agent loads specific tools into the conversation on demand
 * 4. Loaded tools become immediately available for use
 *
 * This pattern dramatically reduces context usage when working with many tools (100+).
 *
 * @example
 * ```typescript
 * const toolSearch = new ToolSearchProcessor({
 *   tools: {
 *     createIssue: githubTools.createIssue,
 *     sendEmail: emailTools.send,
 *     // ... 100+ tools
 *   },
 *   search: { topK: 5, minScore: 0 },
 *   ttl: 3600000, // 1 hour (default)
 * });
 *
 * const agent = new Agent({
 *   name: 'my-agent',
 *   inputProcessors: [toolSearch],
 *   tools: {}, // Always-available tools (if any)
 * });
 * ```
 */
/** Meta-tools this processor injects; never searchable, never withheld. */
const META_TOOL_NAMES = new Set(['search_tools', 'load_tool']);

/** A searchable set of tools: the tools themselves plus their BM25 index. */
type ToolCatalog = {
  tools: Record<string, Tool<any, any>>;
  index: BM25Index;
  /** Tool ID -> full description, for formatting search results. */
  descriptions: Map<string, string>;
};

function buildToolCatalog(tools: Record<string, Tool<any, any>>): ToolCatalog {
  const index = new BM25Index({}, TOOL_SEARCH_TOKENIZE_OPTIONS);
  const descriptions = new Map<string, string>();

  for (const [key, tool] of Object.entries(tools)) {
    // Request-resolved tools arrive as converted tools, which only carry `id`
    // when the original tool declared one. Fall back to the record key so an
    // id-less tool is still searchable under the name the model calls.
    const name = tool.id || key;
    const description = tool.description || '';
    // The tokenizer lowercases before splitting, so it cannot see case boundaries.
    // Index the words of camelCase/PascalCase IDs (getHTTPResponse -> get HTTP Response);
    // other IDs are left as-is so their scores do not change. A trailing lowercase "s"
    // stays on its acronym (listPRs -> list PRs, not list P Rs).
    const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z](?!s(?![a-z]))[a-z])/g, '$1 $2');
    index.add(name, words === name ? `${name} ${description}` : `${name} ${words} ${description}`);
    descriptions.set(name, description);
  }

  return { tools, index, descriptions };
}

/**
 * Request-resolved tools that should become searchable. Typed loosely because
 * `ProcessInputStepArgs.tools` is an untyped record at the step boundary.
 */
function searchableResolvedTools(tools: Record<string, unknown> | undefined): Record<string, Tool<any, any>> {
  return Object.fromEntries(Object.entries(tools ?? {}).filter(([name]) => !META_TOOL_NAMES.has(name))) as Record<
    string,
    Tool<any, any>
  >;
}

/** Request-resolved tools that stay in the prompt even when search is enabled. */
function unsearchableResolvedTools(tools: Record<string, unknown> | undefined): Record<string, unknown> {
  return Object.fromEntries(Object.entries(tools ?? {}).filter(([name]) => META_TOOL_NAMES.has(name)));
}

export class ToolSearchProcessor implements Processor<'tool-search'> {
  readonly id = 'tool-search';
  readonly name = 'Tool Search Processor';
  readonly description = 'Enables dynamic tool discovery and loading via search';

  private includeResolvedTools: boolean;
  private injectCatalog: boolean;
  private searchConfig: Required<NonNullable<ToolSearchProcessorOptions['search']>>;
  private filter?: ToolSearchProcessorOptions['filter'];

  /** Pluggable backend for loaded-tool state. */
  private store: LoadedToolStore;

  /** Searchable set built from the constructor's `tools`. */
  private staticCatalog: ToolCatalog;

  constructor(options: ToolSearchProcessorOptions) {
    this.includeResolvedTools = options.includeResolvedTools ?? false;
    this.injectCatalog = options.injectCatalog ?? false;
    this.filter = options.filter;
    this.searchConfig = {
      topK: options.search?.topK ?? 5,
      minScore: options.search?.minScore ?? 0,
      autoLoad: options.search?.autoLoad ?? false,
    };

    const storage = options.storage ?? 'in-memory';

    this.store =
      storage === 'context' ? new ContextLoadedToolStore() : new LegacyMapLoadedToolStore({ ttl: options.ttl });

    this.staticCatalog = buildToolCatalog(options.tools);
  }

  /**
   * Get the thread ID from the request context, or undefined when no thread is active.
   * Both stores tolerate an undefined thread ID.
   *
   * The reserved `mastra__threadId` key is only populated by server middleware
   * overrides, so also fall back to the memory context the agent sets after
   * resolving the thread (covers HTTP calls that pass the thread via
   * `memory.thread`).
   */
  private resolveThreadId(requestContext: RequestContext | undefined): string | undefined {
    return (
      (requestContext?.get(MASTRA_THREAD_ID_KEY) as string | undefined) ||
      parseMemoryRequestContext(requestContext)?.thread?.id ||
      undefined
    );
  }

  private getThreadId(args: ProcessInputStepArgs): string | undefined {
    return this.resolveThreadId(args.requestContext);
  }

  private makeStoreContext(args: ProcessInputStepArgs): LoadedToolStoreContext {
    return { threadId: this.getThreadId(args), args };
  }

  private findToolById(catalog: ToolCatalog, toolId: string): Tool<any, any> | undefined {
    return Object.values(catalog.tools).find(tool => tool.id === toolId);
  }

  private findToolForDynamicName(catalog: ToolCatalog, toolName: string): Tool<any, any> | undefined {
    const toolByKey = catalog.tools[toolName];
    const toolById = this.findToolById(catalog, toolName);
    return this.filter ? (toolById ?? toolByKey) : (toolByKey ?? toolById);
  }

  /**
   * The searchable set for one step. Request-resolved tools are indexed fresh
   * each step rather than cached: two requests can expose the same tool names
   * backed by different closures (per-user MCP credentials), so reusing an index
   * across requests would hand one caller another caller's tool instance.
   */
  private catalogForStep(stepTools: Record<string, unknown> | undefined): ToolCatalog {
    if (!this.includeResolvedTools) return this.staticCatalog;
    const resolved = searchableResolvedTools(stepTools);
    if (Object.keys(resolved).length === 0) return this.staticCatalog;
    return buildToolCatalog({ ...this.staticCatalog.tools, ...resolved });
  }

  /**
   * Format the catalog as a newline-separated list of `- \`name\`: description`
   * for injection into the system prompt. Entries are filtered through the
   * `filter` hook (phase `'search'`) so disallowed tools are not advertised.
   * Returns an empty string when no tools are available/allowed.
   */
  private async formatCatalog(catalog: ToolCatalog, requestContext: RequestContext | undefined): Promise<string> {
    const lines: string[] = [];

    for (const name of Object.keys(catalog.tools)) {
      const tool = this.findToolForDynamicName(catalog, name);
      if (!tool) continue;

      const isAllowed = await this.isToolAllowed(tool, requestContext, 'search');
      if (!isAllowed) continue;

      const toolName = tool.id || name;
      const raw = catalog.descriptions.get(toolName) ?? '';
      const description = raw.length > 150 ? raw.slice(0, 147) + '...' : raw;
      lines.push(description ? `- \`${toolName}\`: ${description}` : `- \`${toolName}\``);
    }

    return lines.join('\n');
  }

  private async isToolAllowed(
    tool: Tool<any, any>,
    requestContext: RequestContext | undefined,
    phase: ToolSearchFilterPhase,
  ): Promise<boolean> {
    if (!this.filter) {
      return true;
    }

    try {
      return await this.filter({ toolName: tool.id, tool, requestContext, phase });
    } catch {
      return false;
    }
  }

  private async getSuggestedToolNames(
    catalog: ToolCatalog,
    toolName: string,
    requestContext?: RequestContext,
  ): Promise<string[]> {
    const matchesToolName = (name: string) =>
      name.toLowerCase().includes(toolName.toLowerCase()) || toolName.toLowerCase().includes(name.toLowerCase());

    if (!this.filter) {
      return Object.keys(catalog.tools).filter(matchesToolName);
    }

    const allowedNames: string[] = [];

    for (const name of Object.keys(catalog.tools)) {
      if (!matchesToolName(name)) continue;

      const tool = this.findToolForDynamicName(catalog, name);
      if (!tool) continue;

      const isAllowed = await this.isToolAllowed(tool, requestContext, 'load');
      if (isAllowed) {
        allowedNames.push(name);
        if (allowedNames.length >= 3) break;
      }
    }

    return allowedNames;
  }

  /**
   * Get loaded tools as Tool objects for the given loaded names.
   * Loaded names are resolved by the configured store.
   */
  private async getLoadedTools(
    catalog: ToolCatalog,
    loadedNames: Set<string>,
    requestContext?: RequestContext,
  ): Promise<Record<string, Tool<any, any>>> {
    const loadedTools: Record<string, Tool<any, any>> = {};

    for (const toolName of loadedNames) {
      const tool = this.findToolForDynamicName(catalog, toolName);
      if (tool) {
        const isAllowed = await this.isToolAllowed(tool, requestContext, 'active');
        if (isAllowed) {
          loadedTools[toolName] = tool;
        }
      }
    }

    return loadedTools;
  }

  /**
   * Get loaded tools for the given request context.
   * Used by agent resume paths to rebuild tool executors after approval suspension.
   *
   * Resolution:
   * - If `stepArgs` are supplied, resolve through the store with the live messages.
   * - Otherwise (resume path) resolve from the store using the thread ID derived
   *   from the request context. The context store derives loaded names from the
   *   thread messages returned by `getMessages` (e.g. after a restart, when no
   *   in-process state survives) plus its same-process supplemental set.
   *
   * `tools` carries the resumed request's resolved tools. Without them a loaded
   * request-scoped tool has no entry in the static catalog, so the approved call
   * would resume with no executor.
   */
  public async getLoadedToolsForRequestContext(args?: {
    requestContext?: RequestContext;
    stepArgs?: ProcessInputStepArgs;
    tools?: Record<string, unknown>;
    getMessages?: () => Promise<ProcessInputStepArgs['messages']>;
    /** Messages of an in-flight run not yet saved to memory (the run continues in another process). */
    runMessages?: ProcessInputStepArgs['messages'];
    /** Each processor's `durableState` as the run last saved it, by processor id. */
    processorState?: Record<string, Record<string, unknown>>;
    /** Also return the meta-tools: the caller runs a tool call and no `processInputStep` will add them. */
    includeMetaTools?: boolean;
  }): Promise<Record<string, Tool<any, any>>> {
    if (args?.stepArgs) {
      const loadedNames = await this.store.getLoadedNames(this.makeStoreContext(args.stepArgs));
      // Fall back to the step's own request context so active-phase filtering still
      // runs when the caller only supplies stepArgs.
      return this.getLoadedTools(
        this.catalogForStep(args.stepArgs.tools),
        loadedNames,
        args.requestContext ?? args.stepArgs.requestContext,
      );
    }

    const threadId = this.resolveThreadId(args?.requestContext);
    const messages =
      this.store instanceof ContextLoadedToolStore && args?.getMessages ? await args.getMessages() : undefined;
    const loadedNames = new Set(await this.store.getLoadedNames({ threadId, args: undefined, messages }));
    // A non-context store loses its state with the process; tools this run loaded are still
    // recorded in its own messages, or in `durableState` once memory prunes those.
    if (!(this.store instanceof ContextLoadedToolStore)) {
      const saved = (args?.processorState?.[this.id]?.loadedToolNames as string[] | undefined) ?? [];
      const derived = deriveLoadedNamesFromMessages({ messages: args?.runMessages ?? [] });
      for (const name of [...saved, ...derived]) loadedNames.add(name);
    }
    const catalog = this.catalogForStep(args?.tools);
    const loadedTools = await this.getLoadedTools(catalog, loadedNames, args?.requestContext);
    if (!args?.includeMetaTools) return loadedTools;
    const metaTools = this.createMetaTools({
      catalog,
      loadedToolNames: loadedNames,
      storeContext: { threadId },
      requestContext: args.requestContext,
      searchAvailable: true,
      loadAvailable: !this.searchConfig.autoLoad,
    });
    return { ...metaTools, ...loadedTools };
  }

  /**
   * Clear loaded tools for a specific thread (useful for testing).
   *
   * Only affects the default `storage: 'in-memory'` store; a no-op for the
   * `'context'` store, where loaded state lives in the conversation messages.
   *
   * @param threadId - The thread ID to clear, or 'default' if not provided
   */
  public clearState(threadId: string = 'default'): void {
    if (this.store instanceof LegacyMapLoadedToolStore) this.store.clearState(threadId);
  }

  /**
   * Clear all thread state for this processor instance (useful for testing).
   *
   * Only affects the default `storage: 'in-memory'` store.
   */
  public clearAllState(): void {
    if (this.store instanceof LegacyMapLoadedToolStore) this.store.clearAllState();
  }

  /**
   * Get statistics about current in-memory thread state (useful for monitoring).
   *
   * Only meaningful for the default `storage: 'in-memory'` store; returns zero
   * counts for the `'context'` store.
   */
  public getStateStats(): { threadCount: number; oldestAccessTime: number | null } {
    return this.store instanceof LegacyMapLoadedToolStore
      ? this.store.getStateStats()
      : { threadCount: 0, oldestAccessTime: null };
  }

  /**
   * Manually trigger cleanup of stale in-memory state (useful for testing).
   *
   * Only affects the default `storage: 'in-memory'` store; returns 0 for the
   * `'context'` store.
   *
   * @returns Number of threads cleaned up
   */
  public cleanupNow(): number {
    return this.store instanceof LegacyMapLoadedToolStore ? this.store.cleanupStaleState() : 0;
  }

  /**
   * Search for tools matching the query using BM25 ranking
   * with name-match boosting.
   *
   * @param query - Search keywords
   * @returns Array of matching tools with scores, sorted by relevance
   */
  private async searchTools(
    catalog: ToolCatalog,
    query: string,
    requestContext?: RequestContext,
  ): Promise<SearchResult[]> {
    if (catalog.index.size === 0) return [];

    // Deduplicate only this search query; document term frequency and generic
    // workspace BM25 query-frequency semantics remain unchanged.
    const queryTokens = [...new Set(tokenize(query, TOOL_SEARCH_TOKENIZE_OPTIONS))];
    const queryLower = query.toLowerCase();
    const exactNames = new Set<string>();
    for (const name of catalog.descriptions.keys()) {
      const nameLower = name.toLowerCase();
      if (!queryLower.includes(nameLower)) continue;
      const escapedName = nameLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // Hyphens and underscores belong to IDs: do not match a suffix or prefix
      // of another identifier. Punctuation around a complete ID is allowed.
      if (new RegExp(`(?:^|[^\\p{L}\\p{N}_-])${escapedName}(?=$|[^\\p{L}\\p{N}_-])`, 'u').test(queryLower)) {
        exactNames.add(name);
      }
    }

    // Retrieve all matches for exact names and filters so named tools retain their
    // BM25 score and denied tools cannot crowd out allowed ones. Bound ordinary searches.
    const searchLimit = this.filter || exactNames.size > 0 ? catalog.index.size : this.searchConfig.topK * 2;
    const candidates = new Map(
      catalog.index.search(queryTokens.join(' '), searchLimit, 0).map(result => [result.id, result.score]),
    );
    // A complete ID may have no indexed tokens (for example, a one-letter ID).
    for (const name of exactNames) {
      if (!candidates.has(name)) candidates.set(name, 0);
    }

    const boostedResults = [...candidates].map(([id, bm25Score]) => {
      let score = bm25Score + (exactNames.has(id) ? 5 : 0);
      const nameLower = id.toLowerCase();
      for (const term of queryTokens) {
        if (nameLower !== term && nameLower.includes(term)) score += 2;
      }
      return { id, score };
    });

    const filteredResults: typeof boostedResults = [];
    for (const result of boostedResults.sort(
      (a, b) => Number(exactNames.has(b.id)) - Number(exactNames.has(a.id)) || b.score - a.score,
    )) {
      if (result.score <= this.searchConfig.minScore) continue;

      const tool = this.findToolById(catalog, result.id);
      if (!tool) continue;

      const isAllowed = await this.isToolAllowed(tool, requestContext, 'search');
      if (isAllowed) {
        filteredResults.push(result);
        if (filteredResults.length >= this.searchConfig.topK) break;
      }
    }

    // Apply topK and format results.
    return filteredResults.slice(0, this.searchConfig.topK).map(r => {
      const description = catalog.descriptions.get(r.id) || '';
      return {
        name: r.id,
        description: description.length > 150 ? description.slice(0, 147) + '...' : description,
        score: Math.round(r.score * 100) / 100,
      };
    });
  }

  /** Builds the meta-tools the model may call, bound to one request's catalog and loaded-tool state. */
  private createMetaTools({
    catalog,
    loadedToolNames,
    storeContext,
    requestContext,
    searchAvailable,
    loadAvailable,
  }: {
    catalog: ToolCatalog;
    loadedToolNames: Set<string>;
    storeContext: LoadedToolStoreContext;
    requestContext: RequestContext | undefined;
    searchAvailable: boolean;
    loadAvailable: boolean;
  }): Record<string, Tool<any, any>> {
    const autoLoad = this.searchConfig.autoLoad;

    // Create the search tool with BM25 ranking
    const searchTool = createTool({
      id: 'search_tools',
      description: autoLoad
        ? 'Search for available tools by keyword. ' +
          "Use this when you need a capability you don't currently have. " +
          'Returns a list of matching tools, which are loaded automatically and ' +
          'can be called now — no separate load step is required.'
        : 'Search for available tools by keyword. ' +
          "Use this when you need a capability you don't currently have. " +
          'Returns a list of matching tools with their names and descriptions.' +
          (loadAvailable ? ' After finding a useful tool, use load_tool to make it available.' : ''),
      inputSchema: z.object({
        query: z.string().describe('Search keywords (e.g., "weather", "github issue", "database query")'),
      }),
      outputSchema: z.object({
        results: z.array(
          z.object({
            name: z.string(),
            description: z.string(),
            score: z.number(),
          }),
        ),
        loaded: z.array(z.string()).optional(),
        message: z.string(),
      }),
      execute: async ({ query }) => {
        // Use BM25 search for relevance-ranked results
        const results = await this.searchTools(catalog, query, requestContext);

        if (results.length === 0) {
          return {
            results: [],
            message: `No tools found matching "${query}". Try different keywords.`,
          };
        }

        if (autoLoad) {
          // Activate the matches immediately. They become usable on the next step —
          // no explicit load_tool call needed. The store records the activation;
          // for the context store this result in the conversation messages is the durable record.
          const newlyLoaded: string[] = [];
          for (const result of results) {
            if (!loadedToolNames.has(result.name)) {
              newlyLoaded.push(result.name);
            }
          }
          await this.store.addLoaded(newlyLoaded, storeContext);
          for (const name of newlyLoaded) loadedToolNames.add(name);

          return {
            results,
            loaded: results.map(r => r.name),
            message:
              `Found and loaded ${results.length} tool(s): ${results.map(r => r.name).join(', ')}. ` +
              `Call them now.` +
              (newlyLoaded.length < results.length ? ' Some were already loaded.' : ''),
          };
        }

        return {
          results,
          message: loadAvailable
            ? `Found ${results.length} tool(s). Use load_tool with an exact toolName or a toolNames array to make them available.`
            : `Found ${results.length} tool(s): ${results.map(r => r.name).join(', ')}.`,
        };
      },
    });

    // Create the load tool that uses thread-scoped state.
    // In auto-load mode this meta-tool is not exposed (search_tools activates matches itself).
    const loadTool = createTool({
      id: 'load_tool',
      description:
        'Load one or more tools into your context. ' +
        (searchAvailable ? 'Call this after finding tools with search_tools. ' : '') +
        'Once loaded, tools will be available for use. ' +
        'Pass a single toolName or an array of toolNames to load multiple tools at once.',
      inputSchema: z.object({
        toolName: z.string().optional().describe('The exact name of a tool to load (from search results)'),
        toolNames: z
          .array(z.string())
          .optional()
          .describe('Array of exact tool names to load in one call (from search results)'),
      }),
      outputSchema: z.object({
        success: z.boolean(),
        message: z.string(),
        loadedCount: z.number().optional(),
        toolName: z.string().optional(),
        loaded: z.array(z.string()).optional(),
        notFound: z.array(z.string()).optional(),
        alreadyLoaded: z.array(z.string()).optional(),
      }),
      execute: async ({ toolName, toolNames }) => {
        // Determine which tools to load
        let toLoad: string[];
        const toolNamesProvided = toolNames !== undefined;
        if (toolNamesProvided && toolNames!.length === 0 && !toolName) {
          return {
            success: false,
            message: 'toolNames array must not be empty.',
          };
        }
        if (toolNamesProvided && toolNames!.length > 0) {
          // Merge toolName into toolNames if both provided, then dedupe
          const base: string[] = [...toolNames!];
          if (toolName) base.push(toolName);
          toLoad = Array.from(new Set(base));
        } else if (toolName) {
          toLoad = [toolName];
        } else {
          return {
            success: false,
            message: 'You must provide either toolName (string) or toolNames (array) to load.',
          };
        }

        const notFound: string[] = [];
        const alreadyLoaded: string[] = [];
        const loaded: string[] = [];

        for (const name of toLoad) {
          // Check if tool exists
          const matchingTool = this.findToolForDynamicName(catalog, name);

          if (!matchingTool) {
            notFound.push(name);
            continue;
          }

          const isAllowed = await this.isToolAllowed(matchingTool, requestContext, 'load');
          if (!isAllowed) {
            notFound.push(name);
            continue;
          }

          // Check if already loaded (snapshot of prior steps, plus this call).
          if (loadedToolNames.has(name) || loaded.includes(name)) {
            alreadyLoaded.push(name);
            continue;
          }

          loaded.push(name);
        }

        // Record newly loaded tools in the store. For the context store this
        // result in the conversation messages is the durable record.
        await this.store.addLoaded(loaded, storeContext);
        for (const name of loaded) loadedToolNames.add(name);

        // Build response based on how many tools were requested
        // Only use single-tool backward-compatible shape when using the legacy toolName param
        if (toLoad.length === 1 && !toolNamesProvided) {
          // Single-tool response (backward compatible shape)
          if (notFound.length > 0) {
            const name = toLoad[0]!;
            const suggestions = await this.getSuggestedToolNames(catalog, name, requestContext);
            let message = `Tool "${name}" not found.`;
            if (suggestions.length > 0) {
              message += ` Did you mean: ${suggestions.slice(0, 3).join(', ')}?`;
            } else if (searchAvailable) {
              message += ' Use search_tools to find available tools.';
            }
            return { success: false, message, toolName: name };
          }
          if (alreadyLoaded.length > 0) {
            return {
              success: true,
              message: `Tool "${alreadyLoaded[0]}" is already loaded and available.`,
              toolName: alreadyLoaded[0],
            };
          }
          return {
            success: true,
            message: `Tool "${loaded[0]}" loaded successfully. You can call it now.`,
            toolName: loaded[0],
          };
        }

        // Multi-tool response
        const parts: string[] = [];
        if (loaded.length > 0) parts.push(`Loaded: ${loaded.join(', ')} — call them now`);
        if (alreadyLoaded.length > 0) parts.push(`Already loaded: ${alreadyLoaded.join(', ')}`);
        if (notFound.length > 0) parts.push(`Not found: ${notFound.join(', ')}`);

        return {
          success: notFound.length === 0,
          message: parts.join(' | '),
          loadedCount: loaded.length,
          loaded: loaded.length > 0 ? loaded : undefined,
          notFound: notFound.length > 0 ? notFound : undefined,
          alreadyLoaded: alreadyLoaded.length > 0 ? alreadyLoaded : undefined,
        };
      },
    });

    return {
      ...(searchAvailable ? { search_tools: searchTool } : {}),
      // load_tool is omitted in auto-load mode — search_tools activates matches directly.
      ...(loadAvailable ? { load_tool: loadTool } : {}),
    };
  }

  async processInputStep(args: ProcessInputStepArgs) {
    const { tools, messageList, activeTools } = args;
    const catalog = this.catalogForStep(tools);
    const storeContext = this.makeStoreContext(args);
    // Snapshot of names already loaded as of this step. Newly activated tools are
    // recorded via the store and become available on the model's next step.
    const loadedToolNames = new Set(await this.store.getLoadedNames(storeContext));
    // An earlier step of this run may have loaded tools in another process, whose in-memory state is
    // not visible here. The run's own messages record them, including those memory has already saved.
    if (!(this.store instanceof ContextLoadedToolStore)) {
      const messages = await messageList.getRunResponseMessages();
      const runLoadedNames = new Set([
        ...((args.durableState?.loadedToolNames as string[] | undefined) ?? []),
        ...deriveLoadedNamesFromMessages({ messages }),
      ]);
      for (const name of runLoadedNames) loadedToolNames.add(name);
      // Memory can prune the message that loaded a tool, and another process can't read it back then.
      if (runLoadedNames.size > 0 && args.durableState) args.durableState.loadedToolNames = [...runLoadedNames];
    }

    const autoLoad = this.searchConfig.autoLoad;

    // Gate each meta-tool on the caller's activeTools allowlist: when a caller
    // removes a meta-tool, the model must never be told it exists. `activeTools`
    // is optional — undefined means unrestricted.
    const searchAvailable = !activeTools || activeTools.includes('search_tools');
    const loadAvailable = !autoLoad && (!activeTools || activeTools.includes('load_tool'));

    // Add system instruction about the meta-tools, mentioning only those the
    // model can actually call.
    const instructionParts: string[] = [];
    if (searchAvailable) {
      instructionParts.push(
        autoLoad
          ? 'To discover available tools, call search_tools with a keyword query. ' +
              'Matching tools are loaded automatically — there is no separate load step. ' +
              'After searching, call the tool directly.'
          : 'To discover available tools, call search_tools with a keyword query.',
      );
    }
    if (loadAvailable) {
      instructionParts.push(
        'To add one or more tools to the conversation, call load_tool with a toolName or toolNames array. ' +
          'Tools must be loaded before they can be used.',
      );
    }
    if (instructionParts.length > 0) {
      messageList.addSystem(instructionParts.join(' '));
    }

    // Optionally inject the catalog so the model can skip the search step and
    // load tools directly. Only inject when a meta-tool can act on it: load_tool
    // in manual mode, search_tools in auto-load mode.
    if (this.injectCatalog && (autoLoad ? searchAvailable : loadAvailable)) {
      const catalogList = await this.formatCatalog(catalog, args.requestContext);
      if (catalogList) {
        messageList.addSystem(
          (autoLoad
            ? 'The following tools can be found with search_tools. Any listed tool that is not in your tool list cannot be called yet. ' +
              'Call search_tools with a keyword first — matching tools are then loaded automatically ' +
              'and can be called in the next step.'
            : 'The following tools are available to load. Call load_tool with a toolName or toolNames array ' +
              'to add one or more before using them — no search step is required.' +
              (searchAvailable ? ' search_tools is also available if you need to rediscover tools by keyword.' : '')) +
            '\n\nAvailable tools:\n' +
            catalogList,
        );
      }
    }

    const metaTools = this.createMetaTools({
      catalog,
      loadedToolNames,
      storeContext,
      requestContext: args.requestContext,
      searchAvailable,
      loadAvailable,
    });

    // Get loaded tools as of this step's snapshot.
    const loadedTools = await this.getLoadedTools(catalog, loadedToolNames, args.requestContext);

    // Return merged tools, ordered to keep the cacheable prefix stable:
    // meta-tool(s) first (always present, fixed position), then existing tools,
    // then loaded tools appended last. Appending newly activated tools rather than
    // interleaving them preserves the tool-definition prefix so prompt caching is
    // not invalidated when a tool is loaded mid-conversation.
    return {
      tools: {
        // Meta-tools are gated on the caller's activeTools allowlist. When a
        // meta-tool is excluded the model is not offered it; loaded tools below
        // are always preserved.
        ...metaTools,
        // When request-resolved tools are searchable they are withheld here:
        // leaving them in would defeat the point, since they would still occupy
        // prompt space. They come back through `loadedTools` once loaded.
        ...(this.includeResolvedTools ? unsearchableResolvedTools(tools) : (tools ?? {})),
        ...loadedTools,
      },
    };
  }
}
