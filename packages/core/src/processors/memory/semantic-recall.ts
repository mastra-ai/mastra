import type { SystemModelMessage } from '@internal/ai-sdk-v5';
import xxhash from 'xxhash-wasm';
import { MessageList, isMastraSignalMessage } from '../../agent';
import type { IMastraLogger } from '../../logger';
import { parseMemoryRequestContext } from '../../memory';
import type { MastraDBMessage, StorageThreadType } from '../../memory';
import { buildMessageEmbeddingRows, resolveMaxChunkChars, upsertMessageVectors } from '../../memory/message-embeddings';
import type { ObservabilityContext } from '../../observability';
import type { RequestContext } from '../../request-context';
import type { MemoryStorage } from '../../storage';
import type { MastraEmbeddingModel, MastraEmbeddingOptions, MastraVector, VectorFilter } from '../../vector';
import type { Processor } from '../index';
import { globalEmbeddingCache } from './embedding-cache';
import { assertEmbeddingDimension, isEmbeddingDimensionMismatchError } from './embedding-dimension';

const DEFAULT_TOP_K = 4;
const DEFAULT_MESSAGE_RANGE = 1; // Will be used for both before and after

type SemanticRecallMessageRetriever = (args: {
  query: string;
  threadId: string;
  resourceId?: string;
}) => Promise<MastraDBMessage[] | undefined>;

export interface SemanticRecallOptions {
  /**
   * Storage instance for retrieving messages
   */
  storage: MemoryStorage;

  /**
   * Vector store for semantic search
   */
  vector: MastraVector;

  /**
   * Embedder for generating query embeddings. Optional only when `vector` is self-embedding,
   * where the store takes text and produces the vectors itself.
   */
  embedder?: MastraEmbeddingModel<string>;

  /**
   * Number of most similar messages to retrieve
   * @default 4
   */
  topK?: number;

  /**
   * Number of context messages to include before/after each match
   * Can be a number (same for before/after) or an object with before/after
   * @default 1
   */
  messageRange?: number | { before: number; after: number };

  /**
   * Scope of semantic search
   * - 'thread': Search within the current thread only
   * - 'resource': Search across all threads for the resource
   * @default 'resource'
   */
  scope?: 'thread' | 'resource';

  /**
   * Minimum similarity score threshold (0-1)
   * Messages below this threshold will be filtered out
   */
  threshold?: number;

  /**
   * Metadata filter for semantic search queries, combined with the scope filter using `$and`.
   * Messages are embedded with their thread's metadata, so it can match thread metadata.
   *
   * @example
   * ```typescript
   * filter: { projectId: { $eq: 'project-a' } }
   * ```
   */
  filter?: VectorFilter;

  /**
   * Index name for the vector store
   * If not provided, will be auto-generated based on embedder model
   */
  indexName?: string;

  /**
   * Optional logger instance for structured logging
   */
  logger?: IMastraLogger;

  /**
   * Options to pass to the embedder when generating embeddings.
   * Use this to pass provider-specific options like outputDimensionality for Google models.
   *
   * @example
   * ```typescript
   * embedderOptions: {
   *   providerOptions: {
   *     google: {
   *       outputDimensionality: 768,
   *       taskType: 'RETRIEVAL_DOCUMENT'
   *     }
   *   }
   * }
   * ```
   */
  embedderOptions?: MastraEmbeddingOptions;

  /**
   * Expected embedding dimension. When set, an embedding of any other length throws
   * before the vector index is created or queried.
   */
  embeddingDimension?: number;

  /**
   * Largest number of characters of message text sent to the embedder in one input. Longer
   * messages are split into chunks, each stored as its own vector row.
   *
   * Characters, not tokens: no single tokenizer matches every embedder. The default of 16,384
   * is about 4096 English tokens. Lower it for Chinese, Japanese or Korean text, or code, which
   * use more tokens per character. When unset and the embedder declares `maxInputTokens`, the
   * ceiling is derived from that instead.
   *
   * @default 16384
   */
  maxChunkChars?: number;
}

/**
 * SemanticRecall is both an input and output processor that:
 * - On input: performs semantic search on historical messages and adds relevant context
 * - On output: creates embeddings for messages being saved to enable future semantic search
 *
 * It uses vector embeddings to find messages similar to the user's query,
 * then retrieves those messages along with surrounding context.
 *
 * @example
 * ```typescript
 * const processor = new SemanticRecall({
 *   storage: memoryStorage,
 *   vector: vectorStore,
 *   embedder: openaiEmbedder,
 *   topK: 5,
 *   messageRange: 2,
 *   scope: 'resource'
 * });
 *
 * // Use with agent
 * const agent = new Agent({
 *   inputProcessors: [processor],
 *   outputProcessors: [processor]
 * });
 * ```
 */
export class SemanticRecall implements Processor {
  readonly id = 'semantic-recall';
  readonly name = 'SemanticRecall';

  private storage: MemoryStorage;
  private vector: MastraVector;
  private embedder?: MastraEmbeddingModel<string>;
  private topK: number;
  private messageRange: { before: number; after: number };
  private scope: 'thread' | 'resource';
  private threshold?: number;
  private filter?: VectorFilter;
  private indexName?: string;
  private logger?: IMastraLogger;
  private embedderOptions?: MastraEmbeddingOptions;
  private embeddingDimension?: number;
  private maxChunkChars: number;

  // xxhash-wasm hasher instance (initialized as a promise)
  private hasher = xxhash();

  // Cache for index dimension validation (per-process)
  // Prevents redundant API calls when index already validated
  private indexValidationCache = new Map<string, { dimension: number }>();

  /**
   * True when the store embeds text itself, so this processor sends it text. False for every
   * store that expects the caller to supply vectors.
   */
  private get isSelfEmbedding(): boolean {
    return !this.embedder && this.vector.isSelfEmbedding;
  }

  constructor(
    options: SemanticRecallOptions,
    private readonly messageRetriever?: SemanticRecallMessageRetriever,
  ) {
    this.storage = options.storage;
    this.vector = options.vector;
    this.embedder = options.embedder;
    this.topK = options.topK ?? DEFAULT_TOP_K;
    this.scope = options.scope ?? 'resource'; // Default to 'resource' to match main's behavior
    this.threshold = options.threshold;
    this.filter = options.filter;
    this.indexName = options.indexName;
    this.logger = options.logger;
    this.embedderOptions = options.embedderOptions;
    this.embeddingDimension = options.embeddingDimension;
    this.maxChunkChars = resolveMaxChunkChars({ maxChunkChars: options.maxChunkChars, embedder: options.embedder });

    // Normalize messageRange to object format
    if (typeof options.messageRange === 'number') {
      this.messageRange = {
        before: options.messageRange,
        after: options.messageRange,
      };
    } else if (options.messageRange) {
      this.messageRange = options.messageRange;
    } else {
      this.messageRange = {
        before: DEFAULT_MESSAGE_RANGE,
        after: DEFAULT_MESSAGE_RANGE,
      };
    }
  }

  async processInput(
    args: {
      messages: MastraDBMessage[];
      messageList: MessageList;
      abort: (reason?: string) => never;
      requestContext?: RequestContext;
    } & Partial<ObservabilityContext>,
  ): Promise<MessageList | MastraDBMessage[]> {
    const { messages, messageList, requestContext } = args;

    // Get memory context from RequestContext
    const memoryContext = parseMemoryRequestContext(requestContext);
    if (!memoryContext) {
      // No memory context available, return messages unchanged
      return messageList;
    }

    const { thread, resourceId } = memoryContext;
    const threadId = thread?.id;

    if (!threadId) {
      // No thread ID available, return messages unchanged
      return messageList;
    }

    // Extract user query from the last user message
    const userQuery = this.extractUserQuery(messages);
    if (!userQuery) {
      // No user query to search with, return messages unchanged
      return messageList;
    }

    try {
      // Perform semantic search
      const similarMessages = await this.performSemanticSearch({
        query: userQuery,
        threadId,
        resourceId,
      });

      if (similarMessages.length === 0) {
        // No similar messages found, return original messages
        return messageList;
      }

      // Filter out messages that are already in the MessageList (added by previous processors or current input)
      // Note: MessageList always assigns IDs, so m.id should never be undefined in practice
      const existingMessages = messageList.get.all.db();
      const existingIds = new Set(existingMessages.map(m => m.id).filter(Boolean));
      const newMessages = similarMessages.filter(m => m.id && !existingIds.has(m.id));

      if (newMessages.length === 0) {
        // All similar messages are already in input, return original messageList
        return messageList;
      }

      const sameThreadMessages = newMessages.filter(m => !m.threadId || m.threadId === threadId);

      // If scope is 'resource', check for cross-thread messages and format them specially
      if (this.scope === 'resource') {
        const crossThreadMessages = newMessages.filter(m => m.threadId && m.threadId !== threadId);
        if (crossThreadMessages.length > 0) {
          // Format cross-thread messages as a system message for context
          const formattedSystemMessage = this.formatCrossThreadMessages(crossThreadMessages, threadId);

          // Add cross-thread messages as a memory tagged system message
          messageList.addSystem(formattedSystemMessage, 'memory');
        }
      }

      if (sameThreadMessages.length) {
        // Add all recalled messages with 'memory' source
        messageList.add(sameThreadMessages, 'memory');
      }
      return messageList;
    } catch (error) {
      if (isEmbeddingDimensionMismatchError(error)) throw error;
      // Log error but don't fail the request
      this.logger?.error('[SemanticRecall] Error during semantic search:', { error });
      return messageList;
    }
  }

  /**
   * Sort recalled messages into a stable order before formatting so that
   * vector-query result ordering (which depends on similarity scores and can
   * vary between runs for equivalent results) doesn't change the rendered
   * prompt. Ordering: createdAt, then threadId, then role (user → assistant →
   * tool → system), then id. Uses plain string comparison (ASCII identifiers)
   * to stay locale-independent across CI/dev machines.
   */
  private sortMessagesForRecall(messages: MastraDBMessage[]): MastraDBMessage[] {
    const roleOrder: Record<string, number> = {
      system: 0,
      user: 1,
      assistant: 2,
      tool: 3,
    };

    const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

    return [...messages].sort((a, b) => {
      const timeDelta = a.createdAt.getTime() - b.createdAt.getTime();
      if (timeDelta !== 0) return timeDelta;

      const threadDelta = cmp(a.threadId ?? '', b.threadId ?? '');
      if (threadDelta !== 0) return threadDelta;

      const roleDelta = (roleOrder[a.role] ?? 99) - (roleOrder[b.role] ?? 99);
      if (roleDelta !== 0) return roleDelta;

      return cmp(a.id ?? '', b.id ?? '');
    });
  }

  /**
   * Format cross-thread messages as a system message with timestamps and labels
   * Uses the exact formatting logic from main that was tested with longmemeval benchmark
   */
  private formatCrossThreadMessages(messages: MastraDBMessage[], currentThreadId: string): SystemModelMessage {
    let result = ``;

    // Convert to v1 format like main did
    const v1Messages = new MessageList().add(this.sortMessagesForRecall(messages), 'memory').get.all.v1();
    let lastYmd: string | null = null;

    for (const msg of v1Messages) {
      const date = msg.createdAt;
      const year = date.getUTCFullYear();
      const month = date.toLocaleString('default', { month: 'short' });
      const day = date.getUTCDate();
      const ymd = `${year}, ${month}, ${day}`;
      const utcHour = date.getUTCHours();
      const utcMinute = date.getUTCMinutes();
      const hour12 = utcHour % 12 || 12;
      const ampm = utcHour < 12 ? 'AM' : 'PM';
      const timeofday = `${hour12}:${utcMinute < 10 ? '0' : ''}${utcMinute} ${ampm}`;

      if (!lastYmd || lastYmd !== ymd) {
        result += `\nthe following messages are from ${ymd}\n`;
      }

      const roleLabel = msg.role.charAt(0).toUpperCase() + msg.role.slice(1);
      let contentText = '';
      if (typeof msg.content === 'string') {
        contentText = msg.content;
      } else if (Array.isArray(msg.content)) {
        // Handle CoreMessageV4 content (array of parts)
        const textParts = msg.content.filter((p: any) => p.type === 'text');
        contentText = textParts.map((p: any) => p.text).join(' ');
      }

      result += `Message ${msg.threadId && msg.threadId !== currentThreadId ? 'from previous conversation' : ''} at ${timeofday}: ${roleLabel}: ${contentText}\n`;

      lastYmd = ymd;
    }

    const formattedContent = `The following messages were remembered from a different conversation:\n<remembered_from_other_conversation>\n${result}<end_remembered_from_other_conversation>`;

    return {
      role: 'system',
      content: formattedContent,
    };
  }

  /**
   * Check if a message is a user turn delivered through the agent signal
   * pipeline. User messages sent via `agent.sendMessage` (e.g. the Studio
   * playground) are stored as `role: 'signal'` rows and only projected to
   * `role: 'user'` at prompt time — after input processors run — so they must
   * be treated as user messages when extracting the recall query.
   */
  private isUserMessageSignal(message: MastraDBMessage): boolean {
    if (!isMastraSignalMessage(message)) return false;
    const signal = message.content.metadata?.signal;
    if (typeof signal !== 'object' || signal === null || Array.isArray(signal)) return false;
    const type = (signal as { type?: unknown }).type;
    return type === 'user' || type === 'user-message';
  }

  /**
   * Extract the user query from messages for semantic search
   */
  private extractUserQuery(messages: MastraDBMessage[]): string | null {
    // Find the last user message (plain or signal-delivered)
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (!msg) continue;

      if (msg.role === 'user' || this.isUserMessageSignal(msg)) {
        // Extract text content from MastraMessageV2
        // Ensure msg.content is an object before accessing nested properties
        if (typeof msg.content !== 'object' || msg.content === null) {
          continue;
        }

        // First check if there's a content string
        if (typeof msg.content.content === 'string' && msg.content.content !== '') {
          return msg.content.content;
        }

        // Otherwise extract from parts - combine all text parts
        const textParts: string[] = [];
        msg.content.parts?.forEach((part: any) => {
          if (part.type === 'text' && part.text) {
            textParts.push(part.text);
          }
        });
        const textContent = textParts.join(' ');

        if (textContent) {
          return textContent;
        }
      }
    }
    return null;
  }

  /**
   * Perform semantic search using vector embeddings
   */
  private async performSemanticSearch({
    query,
    threadId,
    resourceId,
  }: {
    query: string;
    threadId: string;
    resourceId?: string;
  }): Promise<MastraDBMessage[]> {
    const retrieved = await this.messageRetriever?.({ query, threadId, resourceId });
    if (retrieved) return retrieved;

    // Ensure vector index exists
    const indexName = this.indexName || this.getDefaultIndexName();

    // On a self-embedding store there is nothing to embed and no dimension to validate:
    // the query text goes to the database as text.
    const { embeddings, dimension } = this.isSelfEmbedding
      ? { embeddings: [], dimension: undefined }
      : await this.embedMessageContent(query, indexName);
    await this.ensureVectorIndex(indexName, dimension);

    // Perform vector search for each embedding
    const vectorResults: Array<{
      id: string;
      score: number;
      metadata?: Record<string, any>;
    }> = [];

    const scopeFilter = this.scope === 'resource' && resourceId ? { resource_id: resourceId } : { thread_id: threadId };
    // Same combination as Memory.recall(), so agent runs and direct recall return the same messages.
    const filter = this.filter ? { $and: [scopeFilter, this.filter] } : scopeFilter;
    if (this.isSelfEmbedding) {
      // `queryText` is not on the shared QueryVectorParams; only self-embedding stores accept
      // it, and they are the only ones reached here.
      const results = await this.vector.query({ indexName, queryText: query, topK: this.topK, filter } as never);
      vectorResults.push(...results);
    } else {
      for (const embedding of embeddings) {
        const results = await this.vector.query({
          indexName,
          queryVector: embedding,
          topK: this.topK,
          filter,
        });

        vectorResults.push(...results);
      }
    }
    // Filter by threshold if specified
    const filteredResults =
      this.threshold !== undefined ? vectorResults.filter(r => r.score >= this.threshold!) : vectorResults;

    if (filteredResults.length === 0) {
      return [];
    }

    // Retrieve messages with context
    const result = await this.storage.listMessages({
      threadId,
      resourceId,
      include: filteredResults.map(r => ({
        id: r.metadata?.message_id,
        threadId: r.metadata?.thread_id,
        withNextMessages: this.messageRange.after,
        withPreviousMessages: this.messageRange.before,
      })),
      perPage: 0,
    });

    return result.messages;
  }

  /**
   * Generate embeddings for message content
   */
  /**
   * Hash content using xxhash for fast cache key generation
   * Includes index name to ensure cache isolation between different embedding models/dimensions
   */
  private async hashContent(content: string, indexName: string): Promise<string> {
    const h = await this.hasher;
    const combined = `${indexName}:${content}`;
    return h.h64(combined).toString(16);
  }

  private async embedMessageContent(
    content: string,
    indexName: string,
  ): Promise<{
    embeddings: number[][];
    dimension: number;
  }> {
    // Check global cache first
    const contentHash = await this.hashContent(content, indexName);
    const cachedEmbedding = globalEmbeddingCache.get(contentHash);

    if (cachedEmbedding) {
      return {
        embeddings: [cachedEmbedding],
        dimension: cachedEmbedding.length,
      };
    }

    // Generate embedding if not cached
    // Note: embedderOptions may contain providerOptions for controlling embedding behavior
    // (e.g., outputDimensionality for Google models). The user is responsible for providing
    // options compatible with their embedder's SDK version.
    if (!this.embedder) {
      throw new Error(
        'SemanticRecall was asked to embed text but has no embedder, and its vector store does not embed server-side.',
      );
    }
    const result = await this.embedder.doEmbed({
      values: [content],
      ...(this.embedderOptions as any),
    });

    // Cache the first embedding in global cache
    if (result.embeddings[0]) {
      globalEmbeddingCache.set(contentHash, result.embeddings[0]);
    }

    return {
      embeddings: result.embeddings,
      dimension: result.embeddings[0]?.length || 0,
    };
  }

  /**
   * Embeds the chunks of one message, reusing cached embeddings. The cache misses go out in one
   * `doEmbed` call (split only by the model's `maxEmbeddingsPerCall`), so a long message doesn't
   * fan out into one request per chunk.
   *
   * @returns One embedding per chunk, in order.
   */
  private async embedChunks(chunks: string[], indexName: string): Promise<number[][]> {
    const keys = await Promise.all(chunks.map(chunk => this.hashContent(chunk, indexName)));
    const embeddings = keys.map(key => globalEmbeddingCache.get(key));
    const missing = embeddings.flatMap((embedding, i) => (embedding ? [] : [i]));
    if (missing.length === 0) return embeddings as number[][];

    if (!this.embedder) {
      throw new Error(
        'SemanticRecall was asked to embed text but has no embedder, and its vector store does not embed server-side.',
      );
    }
    const declaredLimit = Number(await this.embedder.maxEmbeddingsPerCall);
    const perCall = Number.isFinite(declaredLimit) && declaredLimit > 0 ? declaredLimit : missing.length;
    for (let start = 0; start < missing.length; start += perCall) {
      const batch = missing.slice(start, start + perCall);
      const result = await this.embedder.doEmbed({
        values: batch.map(i => chunks[i]!),
        ...(this.embedderOptions as any),
      });
      batch.forEach((chunkIndex, i) => {
        const embedding = result.embeddings[i];
        if (!embedding) return;
        embeddings[chunkIndex] = embedding;
        globalEmbeddingCache.set(keys[chunkIndex]!, embedding);
      });
    }
    return embeddings.filter(embedding => embedding !== undefined);
  }

  /**
   * Metadata of the threads messages are written for. The run's thread carries its metadata when
   * the agent loaded it; storage is read only for threads that arrive without it, such as a
   * durable finalize step that rebuilt the request context from an id.
   */
  private async loadThreadMetadata(
    threadIds: string[],
    runThread: Partial<StorageThreadType> | undefined,
  ): Promise<Map<string, Record<string, unknown>>> {
    const metadataByThread = new Map<string, Record<string, unknown>>();
    await Promise.all(
      threadIds.map(async threadId => {
        const thread =
          runThread?.id === threadId && runThread.metadata !== undefined
            ? runThread
            : await this.storage.getThreadById({ threadId });
        if (thread?.metadata) metadataByThread.set(threadId, thread.metadata);
      }),
    );
    return metadataByThread;
  }

  /**
   * Get default index name based on embedder model
   */
  private getDefaultIndexName(): string {
    const model = this.embedder?.modelId || (this.vector.isSelfEmbedding ? 'server' : 'default');
    // Sanitize model ID to create valid SQL identifier:
    // - Replace hyphens, periods, and other special chars with underscores
    // - Ensure it starts with a letter or underscore
    // - Limit to 63 characters total
    const sanitizedModel = model.replace(/[^a-zA-Z0-9_]/g, '_');
    const indexName = `mastra_memory_${sanitizedModel}`;
    return indexName.slice(0, 63);
  }

  /**
   * Ensure vector index exists with correct dimensions
   * Uses in-memory cache to avoid redundant validation calls
   */
  private async ensureVectorIndex(indexName: string, dimension?: number): Promise<void> {
    if (dimension === undefined) {
      // A self-embedding store derives the dimension from its own model, so there is nothing
      // to pass or to validate. Creating the index is left to the store's own configuration.
      if (this.indexValidationCache.has(indexName)) return;
      await this.vector.createIndex({ indexName } as never);
      this.indexValidationCache.set(indexName, { dimension: 0 });
      return;
    }

    assertEmbeddingDimension(this.embeddingDimension, dimension);

    // Check cache first - if already validated in this process, skip
    const cached = this.indexValidationCache.get(indexName);
    if (cached?.dimension === dimension) {
      return;
    }

    // Always call createIndex - it's idempotent and validates dimensions
    // Vector stores handle the "already exists" case and validate dimensions
    await this.vector.createIndex({
      indexName,
      dimension,
      metric: 'cosine',
    });

    // Cache the validated dimension to avoid redundant calls
    this.indexValidationCache.set(indexName, { dimension });
  }

  /**
   * Process output messages to create embeddings for messages being saved
   * This allows semantic recall to index new messages for future retrieval
   */
  async processOutputResult(
    args: {
      messages: MastraDBMessage[];
      messageList?: MessageList;
      abort: (reason?: string) => never;
      requestContext?: RequestContext;
    } & Partial<ObservabilityContext>,
  ): Promise<MessageList | MastraDBMessage[]> {
    const { messages, messageList, requestContext } = args;

    // An embedder is only required when this processor has to produce the vectors itself.
    if (!this.vector || !this.storage || (!this.embedder && !this.isSelfEmbedding)) {
      // Return messageList if available to signal no transformation occurred
      return messageList || messages;
    }

    try {
      const memoryContext = parseMemoryRequestContext(requestContext);

      if (!memoryContext) {
        return messageList || messages;
      }

      if (memoryContext.memoryConfig?.readOnly) {
        return messageList || messages;
      }

      const { thread, resourceId } = memoryContext;
      const threadId = thread?.id;

      if (!threadId) {
        return messageList || messages;
      }

      const indexName = this.indexName || this.getDefaultIndexName();

      // `messages` holds only the response, so the run's new user messages are added from the
      // list. Messages a save-queue flush already drained are no longer "new": that flush
      // embedded them through Memory.saveMessages.
      const messagesToEmbed = [...messages];
      if (messageList) {
        const responseIds = new Set(messagesToEmbed.map(m => m.id));
        messagesToEmbed.push(...messageList.get.input.db().filter(m => !responseIds.has(m.id)));
      }
      const items = messagesToEmbed
        .filter(message => !messageList || messageList.isNewMessage(message))
        .map(message => ({ message }));
      if (items.length === 0) {
        return messageList || messages;
      }

      const embeddedMessages = messageList?.getEmbeddedMessages();
      const rows = await buildMessageEmbeddingRows({
        items,
        embed: this.isSelfEmbedding
          ? undefined
          : async chunks => ({ embeddings: await this.embedChunks(chunks, indexName) }),
        // A message whose embedding fails is logged and skipped while the others are written. It
        // stays out of the record, so a later save-queue flush (savePerStep, the durable finalize)
        // can still embed it; a plain agent without such a flush leaves it unembedded.
        onEmbedError: (error, message) => {
          this.logger?.error(`[SemanticRecall] Error creating embedding for message ${message.id}:`, { error });
        },
        maxChunkChars: this.maxChunkChars,
        loadThreadMetadata: threadIds => this.loadThreadMetadata(threadIds, thread),
        defaults: { threadId, resourceId },
        embeddedMessages,
        indexName,
      });

      if (rows.ids.length > 0) {
        await this.ensureVectorIndex(indexName, rows.dimension);
        await upsertMessageVectors(this.vector, indexName, rows, embeddedMessages);
      }
    } catch (error) {
      if (isEmbeddingDimensionMismatchError(error)) throw error;
      // Log error but don't fail the entire operation
      this.logger?.error('[SemanticRecall] Error in processOutputResult:', { error });
    }

    // Return messageList to signal no message transformation occurred
    // (we only created embeddings as a side effect)
    return messageList || messages;
  }
}
