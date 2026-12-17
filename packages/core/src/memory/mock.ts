import type { JSONSchema7 } from 'json-schema';
import { z } from 'zod/v4';
import type { MastraDBMessage } from '../agent/message-list';
import type { AgentSignalType } from '../agent/signals';
import { ErrorCategory, ErrorDomain, MastraError } from '../error';
import { toStandardSchema, standardSchemaToJSONSchema } from '../schema';
import type {
  MastraCompositeStore,
  MemoryStorage,
  StorageListMessagesInput,
  StorageListThreadsInput,
  StorageListThreadsOutput,
  StorageCloneThreadInput,
  StorageCloneThreadOutput,
  StorageCopyThreadOutput,
} from '../storage';
import { InMemoryStore } from '../storage';
import { createTool } from '../tools';
import type { ToolAction } from '../tools';
import { filterSystemReminderMessages, MastraMemory } from './memory';
import type {
  StorageThreadType,
  MemoryConfigInternal,
  MessageDeleteInput,
  WorkingMemoryTemplate,
  WorkingMemory,
  SharedMemoryConfig,
} from './types';

/**
 * Deep-merge working memory objects.
 * Matches the semantics of `deepMergeWorkingMemory` in `@mastra/memory`:
 * - `null` values delete the corresponding key, even when the key or its parent object does
 *   not exist yet (so padded nulls never get stored literally)
 * - Arrays are replaced entirely (not merged element-by-element)
 * - Nested plain objects are merged recursively
 * - Primitives and new keys are set directly
 * - The returned object is always newly constructed and never aliases `update`
 */
function deepMergeWorkingMemory(
  existing: Record<string, unknown> | null | undefined,
  update: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (!update || typeof update !== 'object' || Object.keys(update).length === 0) {
    return existing && typeof existing === 'object' ? { ...existing } : {};
  }
  const base = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
  const result: Record<string, unknown> = { ...base };

  for (const key of Object.keys(update)) {
    const updateValue = update[key];
    const existingValue = result[key];

    if (updateValue === null) {
      delete result[key];
    } else if (Array.isArray(updateValue)) {
      result[key] = updateValue;
    } else if (typeof updateValue === 'object' && updateValue !== null) {
      const existingBranch =
        existingValue && typeof existingValue === 'object' && !Array.isArray(existingValue)
          ? (existingValue as Record<string, unknown>)
          : undefined;

      result[key] = deepMergeWorkingMemory(existingBranch, updateValue as Record<string, unknown>);
    } else {
      result[key] = updateValue;
    }
  }

  return result;
}

export class MockMemory extends MastraMemory {
  constructor({
    storage,
    enableWorkingMemory = false,
    workingMemoryTemplate,
    enableMessageHistory = true,
    options,
    vector,
    embedder,
    embeddingDimension,
  }: {
    storage?: MastraCompositeStore;
    vector?: SharedMemoryConfig['vector'];
    embedder?: SharedMemoryConfig['embedder'];
    embeddingDimension?: number;
    enableWorkingMemory?: boolean;
    enableMessageHistory?: boolean;
    workingMemoryTemplate?: string;
    options?: SharedMemoryConfig['options'];
  } = {}) {
    super({
      name: 'mock',
      storage: storage || new InMemoryStore(),
      vector,
      embedder,
      embeddingDimension,
      options: {
        ...options,
        workingMemory: enableWorkingMemory
          ? ({
              ...options?.workingMemory,
              enabled: true,
              ...(workingMemoryTemplate !== undefined ? { template: workingMemoryTemplate } : {}),
            } as WorkingMemory)
          : options?.workingMemory,
        lastMessages: !enableMessageHistory
          ? false
          : options?.messageHistory === undefined
            ? (options?.lastMessages ?? 10)
            : options?.lastMessages,
      },
    });
    this._hasOwnStorage = true;
  }

  protected async getMemoryStore(): Promise<MemoryStorage> {
    const store = await this.storage.getStore('memory');
    if (!store) {
      throw new MastraError({
        id: 'MASTRA_MEMORY_STORAGE_NOT_AVAILABLE',
        domain: ErrorDomain.MASTRA_MEMORY,
        category: ErrorCategory.SYSTEM,
        text: 'Memory storage is not supported by this storage adapter',
      });
    }
    return store;
  }

  async getThreadById({ threadId }: { threadId: string }): Promise<StorageThreadType | null> {
    const memoryStorage = await this.getMemoryStore();
    return memoryStorage.getThreadById({ threadId });
  }

  async saveThread({
    thread,
  }: {
    thread: StorageThreadType;
    memoryConfig?: MemoryConfigInternal;
  }): Promise<StorageThreadType> {
    const memoryStorage = await this.getMemoryStore();
    return memoryStorage.saveThread({ thread });
  }

  /** @internal */
  override async canCreateThreadIfAbsent(): Promise<boolean> {
    if (
      this.saveThread !== MockMemory.prototype.saveThread ||
      this.createThread !== MockMemory.prototype.createThread
    ) {
      return false;
    }
    return !!(await this.getMemoryStore()).supportsThreadAdmission;
  }

  /** @internal */
  override async createThreadIfAbsent({
    threadId,
    resourceId,
    title,
    metadata,
  }: {
    threadId: string;
    resourceId: string;
    title?: string;
    metadata?: Record<string, unknown>;
    memoryConfig?: MemoryConfigInternal;
  }): Promise<{ thread: StorageThreadType; created: boolean } | undefined> {
    if (!(await this.canCreateThreadIfAbsent())) return undefined;
    const now = new Date();
    const memoryStorage = await this.getMemoryStore();
    return memoryStorage.createThreadIfAbsent({
      thread: { id: threadId, resourceId, title: title || '', metadata, createdAt: now, updatedAt: now },
    });
  }

  /**
   * Threads live in this memory's storage, so its `updateThreadMetadata` does the read-modify-write.
   * When `getThreadById` or `saveThread` is not MockMemory's own (a subclass method, a class field,
   * or a method assigned on the instance), it gets the default read and save through them instead.
   * @experimental
   */
  override async updateThreadMetadata(args: {
    threadId: string;
    resourceId?: string;
    update: (thread: StorageThreadType) => Record<string, unknown> | undefined;
    memoryConfig?: MemoryConfigInternal;
  }): Promise<StorageThreadType | null> {
    // The update must land where this memory's own thread methods read and write. Replacing either
    // may keep or save threads elsewhere, so it goes through them instead.
    if (
      this.getThreadById !== MockMemory.prototype.getThreadById ||
      this.saveThread !== MockMemory.prototype.saveThread
    ) {
      return super.updateThreadMetadata(args);
    }
    const memoryStorage = await this.getMemoryStore();
    return memoryStorage.updateThreadMetadata({ id: args.threadId, resourceId: args.resourceId, update: args.update });
  }

  async saveMessages({
    messages,
  }: {
    messages: MastraDBMessage[];
    memoryConfig?: MemoryConfigInternal;
  }): Promise<{ messages: MastraDBMessage[] }> {
    const memoryStorage = await this.getMemoryStore();
    return memoryStorage.saveMessages({ messages: messages.filter(message => message.role !== 'system') });
  }

  async listThreads(args: StorageListThreadsInput): Promise<StorageListThreadsOutput> {
    const memoryStorage = await this.getMemoryStore();
    return memoryStorage.listThreads(args);
  }

  async recall(
    args: StorageListMessagesInput & {
      threadConfig?: MemoryConfigInternal;
      vectorSearchString?: string;
      /** @deprecated Use hideSignals: [] to include all, or ['reactive', 'system-reminder'] to hide reminders. */
      includeSystemReminders?: boolean;
      /** true hides all recognized signals, false includes all, or select exact stored types with an array. Overrides includeSystemReminders. */
      hideSignals?: boolean | AgentSignalType[];
    },
  ): Promise<{
    messages: MastraDBMessage[];
    usage?: { tokens: number };
    total: number;
    page: number;
    perPage: number | false;
    hasMore: boolean;
  }> {
    const memoryStorage = await this.getMemoryStore();
    // Extract only the StorageListMessagesInput properties, excluding threadConfig and vectorSearchString
    const {
      threadConfig: _threadConfig,
      vectorSearchString: _vectorSearchString,
      includeSystemReminders,
      hideSignals,
      ...listMessagesArgs
    } = args;
    const result = await memoryStorage.listMessages(listMessagesArgs);

    return {
      ...result,
      messages: filterSystemReminderMessages(
        result.messages.filter(message => message.role !== 'system'),
        includeSystemReminders,
        hideSignals,
      ),
    };
  }

  async updateThread({
    id,
    title,
    metadata,
  }: {
    id: string;
    title?: string;
    metadata?: Record<string, unknown>;
    memoryConfig?: MemoryConfigInternal;
  }): Promise<StorageThreadType> {
    const memoryStorage = await this.getMemoryStore();
    return memoryStorage.patchThread({ id, title, metadata });
  }

  async deleteThread(threadId: string) {
    const memoryStorage = await this.getMemoryStore();
    return memoryStorage.deleteThread({ threadId });
  }

  async deleteMessages(messageIds: MessageDeleteInput): Promise<void> {
    const memoryStorage = await this.getMemoryStore();
    const ids = Array.isArray(messageIds)
      ? messageIds?.map(item => (typeof item === 'string' ? item : item.id))
      : [messageIds];
    return memoryStorage.deleteMessages(ids);
  }

  async getWorkingMemory({
    threadId,
    resourceId,
    memoryConfig,
  }: {
    threadId: string;
    resourceId?: string;
    memoryConfig?: MemoryConfigInternal;
  }): Promise<string | null> {
    const mergedConfig = this.getMergedThreadConfig(memoryConfig);
    const workingMemoryConfig = mergedConfig.workingMemory;

    if (!workingMemoryConfig?.enabled) {
      return null;
    }

    const scope = workingMemoryConfig.scope || 'resource';
    const id = scope === 'resource' ? resourceId : threadId;

    if (!id) {
      return null;
    }

    const memoryStorage = await this.getMemoryStore();
    const resource = await memoryStorage.getResourceById({ resourceId: id });
    return resource?.workingMemory || null;
  }

  public listTools(_config?: MemoryConfigInternal): Record<string, ToolAction<any, any, any>> {
    const mergedConfig = this.getMergedThreadConfig(_config);
    if (!mergedConfig.workingMemory?.enabled || mergedConfig.workingMemory.agentManaged === false) {
      return {};
    }

    const usesMergeSemantics = Boolean(mergedConfig.workingMemory?.schema);
    const description = usesMergeSemantics
      ? `Update the working memory with new information. Data is merged with existing memory - only include fields you want to add or update.`
      : `Update the working memory with new information. Any data not included will be overwritten.`;

    return {
      updateWorkingMemory: createTool({
        id: 'update-working-memory',
        description,
        inputSchema: z.object({ memory: z.string() }),
        execute: async (inputData, context) => {
          const threadId = context?.agent?.threadId;
          const resourceId = context?.agent?.resourceId;

          // Memory can be accessed via context.memory (when agent is part of Mastra instance)
          // or context.memory (when agent is standalone with memory passed directly)
          const memory = (context as any)?.memory;

          if (!memory) {
            throw new Error('Memory instance is required for working memory updates');
          }

          const scope = mergedConfig.workingMemory?.scope || 'resource';
          if (scope === 'thread' && !threadId) {
            throw new Error('Thread ID is required for thread-scoped working memory updates');
          }
          if (scope === 'resource' && !resourceId) {
            throw new Error('Resource ID is required for resource-scoped working memory updates');
          }

          if (threadId) {
            let thread = await memory.getThreadById({ threadId });

            if (!thread) {
              thread = await memory.createThread({
                threadId,
                resourceId,
                memoryConfig: _config,
              });
            }

            if (thread.resourceId && resourceId && thread.resourceId !== resourceId) {
              throw new Error(
                `Thread with id ${threadId} resourceId does not match the current resourceId ${resourceId}`,
              );
            }
          }

          let workingMemory: string;

          if (usesMergeSemantics) {
            const existingRaw = await memory.getWorkingMemory({
              threadId,
              resourceId,
              memoryConfig: _config,
            });

            let existingData: Record<string, unknown> | null = null;
            if (existingRaw) {
              try {
                existingData = typeof existingRaw === 'string' ? JSON.parse(existingRaw) : existingRaw;
              } catch {
                existingData = null;
              }
            }

            const memoryInput = inputData.memory;
            let newData: unknown;
            if (typeof memoryInput === 'string') {
              try {
                newData = JSON.parse(memoryInput);
              } catch {
                newData = memoryInput;
              }
            } else {
              newData = memoryInput;
            }

            if (newData && typeof newData === 'object' && !Array.isArray(newData)) {
              workingMemory = JSON.stringify(
                deepMergeWorkingMemory(
                  existingData as Record<string, unknown> | null,
                  newData as Record<string, unknown>,
                ),
              );
            } else {
              workingMemory = typeof newData === 'string' ? newData : JSON.stringify(newData);
            }
          } else {
            workingMemory = typeof inputData.memory === 'string' ? inputData.memory : JSON.stringify(inputData.memory);
          }

          await memory.updateWorkingMemory({
            threadId,
            resourceId,
            workingMemory,
            memoryConfig: _config,
          });

          return { success: true };
        },
      }),
    };
  }

  async getWorkingMemoryTemplate({
    memoryConfig,
  }: {
    memoryConfig?: MemoryConfigInternal;
  } = {}): Promise<WorkingMemoryTemplate | null> {
    const mergedConfig = this.getMergedThreadConfig(memoryConfig);
    const workingMemoryConfig = mergedConfig.workingMemory;

    if (!workingMemoryConfig?.enabled) {
      return null;
    }

    if (workingMemoryConfig.template) {
      return {
        format: 'markdown' as const,
        content: workingMemoryConfig.template,
      };
    }

    if (workingMemoryConfig.schema) {
      try {
        const schema = workingMemoryConfig.schema;
        let convertedSchema: JSONSchema7;

        // Convert any schema type to JSON Schema using the standard schema interface
        convertedSchema = standardSchemaToJSONSchema(toStandardSchema(schema as any));

        return { format: 'json', content: JSON.stringify(convertedSchema) };
      } catch (error) {
        this.logger?.error?.('Error converting schema', error);
        throw error;
      }
    }

    return null;
  }

  async updateWorkingMemory({
    threadId,
    resourceId,
    workingMemory,
    memoryConfig,
  }: {
    threadId: string;
    resourceId?: string;
    workingMemory: string;
    memoryConfig?: MemoryConfigInternal;
  }) {
    const mergedConfig = this.getMergedThreadConfig(memoryConfig);
    const workingMemoryConfig = mergedConfig.workingMemory;

    if (!workingMemoryConfig?.enabled) {
      return;
    }

    const scope = workingMemoryConfig.scope || 'resource';
    const id = scope === 'resource' ? resourceId : threadId;

    if (!id) {
      throw new Error(`Cannot update working memory: ${scope} ID is required`);
    }

    const memoryStorage = await this.getMemoryStore();
    await memoryStorage.updateResource({
      resourceId: id,
      workingMemory,
    });
  }

  async __experimental_updateWorkingMemoryVNext({
    threadId,
    resourceId,
    workingMemory,
    searchString: _searchString,
    memoryConfig,
  }: {
    threadId: string;
    resourceId?: string;
    workingMemory: string;
    searchString?: string;
    memoryConfig?: MemoryConfigInternal;
  }) {
    try {
      await this.updateWorkingMemory({
        threadId,
        resourceId,
        workingMemory,
        memoryConfig,
      });
      return { success: true, reason: 'Working memory updated successfully' };
    } catch (error) {
      return {
        success: false,
        reason: error instanceof Error ? error.message : 'Failed to update working memory',
      };
    }
  }

  async cloneThread(args: StorageCloneThreadInput): Promise<StorageCloneThreadOutput> {
    const memoryStorage = await this.getMemoryStore();
    return memoryStorage.cloneThread(args);
  }

  override async copyThread(args: StorageCloneThreadInput): Promise<StorageCopyThreadOutput> {
    const memoryStorage = await this.getMemoryStore();
    return memoryStorage.copyThread(args);
  }

  async updateThreadResourceId({
    threadId,
    resourceId,
  }: {
    threadId: string;
    resourceId: string;
    memoryConfig?: MemoryConfigInternal;
  }): Promise<StorageThreadType> {
    const memoryStorage = await this.getMemoryStore();
    return memoryStorage.updateThreadResourceId({ threadId, resourceId });
  }
}
