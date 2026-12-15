import type {
  BackgroundTask,
  BackgroundTaskStatus,
  TaskFilter,
  TaskListResult,
  UpdateBackgroundTask,
  UpdateBackgroundTaskOptions,
} from '@mastra/core/background-tasks';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import { BackgroundTasksStorage, createStorageErrorId, TABLE_BACKGROUND_TASKS } from '@mastra/core/storage';
import type { Service } from 'electrodb';

import { resolveDynamoDBConfig } from '../../db';
import type { DynamoDBDomainConfig } from '../../db';
import { deleteTableData } from '../utils';

const ENTITY = 'background_task';

/**
 * Serializes a JSON value for the DynamoDB entity's string attributes.
 *
 * The attributes hold a JSON document for every value, not just objects: a bare
 * string or number was stored as-is, and `fromElectroRecord` then read it back
 * as a different type (`'42'` became the number `42`, and a JSON-looking string
 * became an object). Encoding every defined value keeps the round-trip
 * lossless. `undefined`/`null` stay unset so a cleared attribute stays cleared
 * instead of becoming the JSON string `'undefined'`.
 *
 * The entity's `jsonSetGet` helper stores strings verbatim and only decodes a
 * value that starts with `{` or `[`, so this is the only place a string scalar
 * is encoded and `fromElectroRecord` is the only place it is decoded.
 * See mastra-ai/mastra#31613.
 */
function serializeJson(v: unknown): any {
  if (v === undefined || v === null) return undefined;
  return JSON.stringify(v);
}

function toElectroRecord(task: BackgroundTask): Record<string, unknown> {
  return {
    entity: ENTITY,
    id: task.id,
    status: task.status,
    toolName: task.toolName,
    toolCallId: task.toolCallId,
    agentId: task.agentId,
    runId: task.runId,
    threadId: task.threadId ?? undefined,
    resourceId: task.resourceId ?? undefined,
    args: serializeJson(task.args),
    result: serializeJson(task.result),
    error: serializeJson(task.error),
    suspendPayload: serializeJson(task.suspendPayload),
    retryCount: task.retryCount,
    maxRetries: task.maxRetries,
    deliveryAttempts: task.deliveryAttempts,
    maxDeliveryAttempts: task.maxDeliveryAttempts,
    timeoutMs: task.timeoutMs,
    createdAt: task.createdAt.toISOString(),
    startedAtIso: task.startedAt?.toISOString(),
    suspendedAtIso: task.suspendedAt?.toISOString(),
    completedAtIso: task.completedAt?.toISOString(),
    ownerId: task.ownerId ?? undefined,
    leaseExpiresAtIso: task.leaseExpiresAt?.toISOString(),
    expiresAtIso: task.expiresAt?.toISOString(),
    metadata: serializeJson(task.metadata),
  };
}

function fromElectroRecord(data: Record<string, any>): BackgroundTask {
  /**
   * Decodes a JSON attribute written by `serializeJson`.
   *
   * Every defined value is stored as a JSON document, string scalars included,
   * so any string has to be parsed — not just the ones that start with `{` or
   * `[`. The try/catch fallback returns the raw string for legacy rows that
   * were stored as plain text.
   */
  const parseJson = (v: unknown): any => {
    if (v == null || v === '') return undefined;
    if (typeof v === 'string') {
      try {
        return JSON.parse(v);
      } catch {
        return v;
      }
    }
    return v;
  };
  const asDate = (v: unknown): Date | undefined => (v ? new Date(String(v)) : undefined);
  return {
    id: String(data.id),
    status: String(data.status) as BackgroundTaskStatus,
    toolName: String(data.toolName),
    toolCallId: String(data.toolCallId),
    args: parseJson(data.args) ?? {},
    agentId: String(data.agentId),
    threadId: data.threadId != null && data.threadId !== '' ? String(data.threadId) : undefined,
    resourceId: data.resourceId != null && data.resourceId !== '' ? String(data.resourceId) : undefined,
    runId: String(data.runId),
    result: parseJson(data.result),
    error: parseJson(data.error),
    suspendPayload: parseJson(data.suspendPayload),
    retryCount: Number(data.retryCount ?? 0),
    maxRetries: Number(data.maxRetries ?? 0),
    deliveryAttempts: data.deliveryAttempts != null ? Number(data.deliveryAttempts) : undefined,
    maxDeliveryAttempts: data.maxDeliveryAttempts != null ? Number(data.maxDeliveryAttempts) : undefined,
    timeoutMs: Number(data.timeoutMs ?? 300_000),
    createdAt: asDate(data.createdAt) ?? new Date(),
    startedAt: asDate(data.startedAtIso),
    suspendedAt: asDate(data.suspendedAtIso),
    completedAt: asDate(data.completedAtIso),
    ownerId: data.ownerId != null && data.ownerId !== '' ? String(data.ownerId) : undefined,
    leaseExpiresAt: asDate(data.leaseExpiresAtIso),
    expiresAt: asDate(data.expiresAtIso),
    metadata: parseJson(data.metadata),
  };
}

export class BackgroundTasksStorageDynamoDB extends BackgroundTasksStorage {
  override readonly supportsTaskExpiry = true;
  private service: Service<Record<string, any>>;

  constructor(config: DynamoDBDomainConfig) {
    super();
    const resolved = resolveDynamoDBConfig(config);
    this.service = resolved.service;
  }

  async dangerouslyClearAll(): Promise<void> {
    await deleteTableData(this.service, TABLE_BACKGROUND_TASKS);
  }

  async createTask(task: BackgroundTask): Promise<void> {
    try {
      await this.service.entities.background_task.create(toElectroRecord(task)).go();
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('DYNAMODB', 'BACKGROUND_TASKS_CREATE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { taskId: task.id },
        },
        error,
      );
    }
  }

  async updateTask(
    taskId: string,
    update: UpdateBackgroundTask,
    options?: UpdateBackgroundTaskOptions,
  ): Promise<boolean> {
    try {
      const setFields: Record<string, unknown> = {};
      // ElectroDB's .set() ignores undefined values, so any field explicitly set
      // to undefined must be cleared via .remove() instead.
      const removeFields: string[] = [];

      if ('status' in update && update.status !== undefined) {
        setFields.status = update.status;
      }
      if ('retryCount' in update && update.retryCount !== undefined) {
        setFields.retryCount = update.retryCount;
      }
      if ('deliveryAttempts' in update) {
        if (update.deliveryAttempts === undefined) {
          removeFields.push('deliveryAttempts');
        } else {
          setFields.deliveryAttempts = update.deliveryAttempts;
        }
      }
      if ('maxDeliveryAttempts' in update) {
        if (update.maxDeliveryAttempts === undefined) {
          removeFields.push('maxDeliveryAttempts');
        } else {
          setFields.maxDeliveryAttempts = update.maxDeliveryAttempts;
        }
      }
      if ('result' in update) {
        if (update.result === undefined || update.result === null) {
          removeFields.push('result');
        } else {
          setFields.result = serializeJson(update.result);
        }
      }
      if ('error' in update) {
        if (update.error === undefined || update.error === null) {
          removeFields.push('error');
        } else {
          setFields.error = serializeJson(update.error);
        }
      }
      if ('suspendPayload' in update) {
        if (update.suspendPayload === undefined || update.suspendPayload === null) {
          removeFields.push('suspendPayload');
        } else {
          setFields.suspendPayload = serializeJson(update.suspendPayload);
        }
      }
      if ('startedAt' in update) {
        if (update.startedAt === undefined || update.startedAt === null) {
          removeFields.push('startedAtIso');
        } else {
          setFields.startedAtIso = update.startedAt.toISOString();
        }
      }
      if ('suspendedAt' in update) {
        if (update.suspendedAt === undefined || update.suspendedAt === null) {
          removeFields.push('suspendedAtIso');
        } else {
          setFields.suspendedAtIso = update.suspendedAt.toISOString();
        }
      }
      if ('completedAt' in update) {
        if (update.completedAt === undefined || update.completedAt === null) {
          removeFields.push('completedAtIso');
        } else {
          setFields.completedAtIso = update.completedAt.toISOString();
        }
      }
      if ('ownerId' in update) {
        if (update.ownerId === undefined || update.ownerId === null) {
          removeFields.push('ownerId');
        } else {
          setFields.ownerId = update.ownerId;
        }
      }
      if ('leaseExpiresAt' in update) {
        if (update.leaseExpiresAt === undefined || update.leaseExpiresAt === null) {
          removeFields.push('leaseExpiresAtIso');
        } else {
          setFields.leaseExpiresAtIso = update.leaseExpiresAt.toISOString();
        }
      }
      if ('expiresAt' in update) {
        if (update.expiresAt === undefined || update.expiresAt === null) {
          removeFields.push('expiresAtIso');
        } else {
          setFields.expiresAtIso = update.expiresAt.toISOString();
        }
      }
      if ('metadata' in update) {
        if (update.metadata === undefined || update.metadata === null) {
          removeFields.push('metadata');
        } else {
          setFields.metadata = serializeJson(update.metadata);
        }
      }

      if (Object.keys(setFields).length === 0 && removeFields.length === 0) return false;

      let op = this.service.entities.background_task.patch({ entity: ENTITY, id: taskId }) as any;
      if (Object.keys(setFields).length > 0) op = op.set(setFields);
      if (removeFields.length > 0) op = op.remove(removeFields);
      if (options?.expectedStatus !== undefined) {
        op = op.where(({ status }: any, { eq }: any) => eq(status, options.expectedStatus));
      }
      if (options?.expectedOwnerId !== undefined) {
        // `null` means "no owner recorded"; legacy rows have no attribute at all, so
        // equality against null (always false in DynamoDB) is not usable here.
        const expectedOwnerId = options.expectedOwnerId;
        op = op.where(({ ownerId }: any, { eq, notExists }: any) =>
          expectedOwnerId === null ? notExists(ownerId) : eq(ownerId, expectedOwnerId),
        );
      }
      if (options?.expectedLeaseExpiresAt !== undefined) {
        const expectedLeaseExpiresAt = options.expectedLeaseExpiresAt;
        op = op.where(({ leaseExpiresAtIso }: any, { eq, notExists }: any) =>
          expectedLeaseExpiresAt === null
            ? notExists(leaseExpiresAtIso)
            : eq(leaseExpiresAtIso, expectedLeaseExpiresAt.toISOString()),
        );
      }
      if (options?.expectedSuspendedAt !== undefined) {
        const expectedSuspendedAt = options.expectedSuspendedAt;
        op = op.where(({ suspendedAtIso }: any, { eq, notExists }: any) =>
          expectedSuspendedAt === null
            ? notExists(suspendedAtIso)
            : eq(suspendedAtIso, expectedSuspendedAt.toISOString()),
        );
      }
      await op.go();
    } catch (error: any) {
      const hadExpectedCondition =
        options?.expectedStatus !== undefined ||
        options?.expectedOwnerId !== undefined ||
        options?.expectedLeaseExpiresAt !== undefined ||
        options?.expectedSuspendedAt !== undefined;
      if (hadExpectedCondition && error?.cause?.name === 'ConditionalCheckFailedException') return false;
      throw new MastraError(
        {
          id: createStorageErrorId('DYNAMODB', 'BACKGROUND_TASKS_UPDATE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { taskId },
        },
        error,
      );
    }
    return true;
  }
  async getTask(taskId: string): Promise<BackgroundTask | null> {
    try {
      const result = await this.service.entities.background_task.get({ entity: ENTITY, id: taskId }).go();
      if (!result.data) return null;
      return fromElectroRecord(result.data);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('DYNAMODB', 'BACKGROUND_TASKS_GET', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { taskId },
        },
        error,
      );
    }
  }

  async listTasks(filter: TaskFilter): Promise<TaskListResult> {
    try {
      // Choose the most selective index based on the filter
      let rawResults: any[] = [];

      if (filter.runId) {
        const res = await this.service.entities.background_task.query
          .byRun({ entity: ENTITY, runId: filter.runId })
          .go({ pages: 'all' });
        rawResults = res.data;
      } else if (filter.agentId) {
        const res = await this.service.entities.background_task.query
          .byAgent({ entity: ENTITY, agentId: filter.agentId })
          .go({ pages: 'all' });
        rawResults = res.data;
      } else if (filter.status && !Array.isArray(filter.status)) {
        const res = await this.service.entities.background_task.query
          .byStatus({ entity: ENTITY, status: filter.status })
          .go({ pages: 'all' });
        rawResults = res.data;
      } else {
        // Fall back to full scan
        const res = await this.service.entities.background_task.scan.go({ pages: 'all' });
        rawResults = res.data;
      }

      let tasks = rawResults.map(fromElectroRecord);

      // Apply remaining in-memory filters
      if (filter.status) {
        const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
        tasks = tasks.filter(t => statuses.includes(t.status));
      }
      if (filter.agentId) tasks = tasks.filter(t => t.agentId === filter.agentId);
      if (filter.threadId) tasks = tasks.filter(t => t.threadId === filter.threadId);
      if (filter.resourceId) tasks = tasks.filter(t => t.resourceId === filter.resourceId);
      if (filter.toolName) tasks = tasks.filter(t => t.toolName === filter.toolName);
      if (filter.toolCallId) tasks = tasks.filter(t => t.toolCallId === filter.toolCallId);
      if (filter.runId) tasks = tasks.filter(t => t.runId === filter.runId);
      if (filter.hasExpiresAt !== undefined) {
        tasks = tasks.filter(t => (t.expiresAt != null) === filter.hasExpiresAt);
      }

      const dateCol = filter.dateFilterBy ?? 'createdAt';
      if (filter.fromDate) {
        tasks = tasks.filter(t => {
          const val = t[dateCol];
          return val != null && val >= filter.fromDate!;
        });
      }
      if (filter.toDate) {
        tasks = tasks.filter(t => {
          const val = t[dateCol];
          return val != null && val < filter.toDate!;
        });
      }

      const orderBy = filter.orderBy ?? 'createdAt';
      const dir = filter.orderDirection === 'desc' ? -1 : 1;
      tasks.sort((a, b) => ((a[orderBy]?.getTime() ?? 0) - (b[orderBy]?.getTime() ?? 0)) * dir);

      const total = tasks.length;

      if (filter.page != null && filter.perPage != null) {
        const start = filter.page * filter.perPage;
        tasks = tasks.slice(start, start + filter.perPage);
      } else if (filter.perPage != null) {
        tasks = tasks.slice(0, filter.perPage);
      }

      return { tasks, total };
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('DYNAMODB', 'BACKGROUND_TASKS_LIST', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }

  async deleteTask(taskId: string): Promise<void> {
    try {
      await this.service.entities.background_task.delete({ entity: ENTITY, id: taskId }).go();
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('DYNAMODB', 'BACKGROUND_TASKS_DELETE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { taskId },
        },
        error,
      );
    }
  }

  async deleteTasks(filter: TaskFilter): Promise<void> {
    const { tasks } = await this.listTasks(filter);
    if (tasks.length === 0) return;
    try {
      // DynamoDB batch-delete limit is 25
      const batchSize = 25;
      for (let i = 0; i < tasks.length; i += batchSize) {
        const batch = tasks.slice(i, i + batchSize).map(t => ({ entity: ENTITY, id: t.id }));
        await this.service.entities.background_task.delete(batch).go();
      }
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('DYNAMODB', 'BACKGROUND_TASKS_DELETE_MANY', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }

  async getRunningCount(): Promise<number> {
    const { total } = await this.listTasks({ status: 'running' });
    return total;
  }

  async getRunningCountByAgent(agentId: string): Promise<number> {
    const { total } = await this.listTasks({ status: 'running', agentId });
    return total;
  }
}
