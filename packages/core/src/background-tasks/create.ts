import type { BackgroundTaskManager } from './manager';
import type {
  BackgroundTaskHandle,
  CheckIfExistingPayload,
  CheckIfRunningPayload,
  CheckIfSuspendedPayload,
  CreateBackgroundTaskOptions,
  ResumeOptions,
} from './types';

/**
 * Creates a self-contained background task handle.
 *
 * Bundles the task payload with per-stream hooks (executor, onChunk, onResult)
 * so each dispatch is fully isolated — no shared mutable state on the manager.
 *
 * @example
 * ```ts
 * const bgTask = createBackgroundTask(manager, {
 *   toolName: 'research',
 *   toolCallId: 'call-1',
 *   args: { query: 'solana' },
 *   agentId: 'agent-1',
 *   runId: 'run-1',
 *   context: {
 *     executor: { execute: (args, opts) => tool.execute(args, opts) },
 *     onChunk: (chunk) => controller.enqueue(chunk),
 *     onResult: (params) => messageList.addToolResult(params),
 *   },
 * });
 *
 * const { task, fallbackToSync } = await bgTask.dispatch();
 * const completed = await bgTask.waitForCompletion();
 * await bgTask.cancel();
 * ```
 */
export function createBackgroundTask(
  manager: BackgroundTaskManager,
  options: CreateBackgroundTaskOptions,
): BackgroundTaskHandle {
  const { context, ...payload } = options;
  let taskId: string | undefined;
  // The suspension this handle resumed; its row stays `suspended` until a worker takes the resume.
  let answeredSuspension: number | undefined;

  return {
    get task() {
      if (!taskId) throw new Error('Task has not been dispatched yet');
      // Synchronous access to task ID — full task data requires async getTask()
      return { id: taskId } as any;
    },

    async dispatch() {
      const result = await manager.enqueue(payload, context);
      taskId = result.task.id;
      return result;
    },

    async checkIfSuspended(args: CheckIfSuspendedPayload) {
      const result = await manager.listTasks({
        toolCallId: args.toolCallId,
        runId: args.runId,
        agentId: args.agentId,
        threadId: args.threadId,
        resourceId: args.resourceId,
        toolName: args.toolName,
        status: 'suspended',
      });
      if (result.total > 0) {
        const task = result.tasks[0];
        if (task) {
          taskId = task.id;
          return true;
        }
      }

      return false;
    },

    async checkIfExisting(args: CheckIfExistingPayload) {
      const result = await manager.listTasks({
        toolCallId: args.toolCallId,
        runId: args.runId,
        agentId: args.agentId,
        threadId: args.threadId,
        resourceId: args.resourceId,
        toolName: args.toolName,
      });
      if (result.total > 1) {
        throw new Error(`Multiple background tasks found for run "${args.runId}" and tool call "${args.toolCallId}"`);
      }

      const task = result.tasks[0];
      if (task) {
        taskId = task.id;
        if (task.status === 'pending' || task.status === 'running' || task.status === 'suspended') {
          manager.registerTaskContext(task.id, context);
        }
      }
      return task;
    },

    async checkIfRunning(args: CheckIfRunningPayload) {
      const result = await manager.listTasks({
        toolCallId: args.toolCallId,
        runId: args.runId,
        agentId: args.agentId,
        threadId: args.threadId,
        resourceId: args.resourceId,
        toolName: args.toolName,
        status: 'running',
      });
      if (result.total > 0) {
        const task = result.tasks[0];
        if (task) {
          taskId = task.id;
          return true;
        }
      }

      return false;
    },

    async resume(resumeData?: unknown, resumeOptions?: ResumeOptions) {
      if (!taskId) throw new Error('Task has not been dispatched yet');
      manager.registerTaskContext(taskId, context);
      try {
        // Only forward options when given, so existing callers see the same call.
        const task = resumeOptions
          ? await manager.resume(taskId, resumeData, resumeOptions)
          : await manager.resume(taskId, resumeData);
        answeredSuspension = task.suspendedAt?.getTime();
        return task;
      } catch (error) {
        manager.deregisterTaskContext(taskId);
        throw error;
      }
    },

    async restart() {
      if (!taskId) throw new Error('Task has not been dispatched yet');
      return manager.restart(taskId, context);
    },

    async cancel() {
      if (!taskId) throw new Error('Task has not been dispatched yet');
      return manager.cancel(taskId);
    },

    async waitForCompletion(waitOptions) {
      if (!taskId) throw new Error('Task has not been dispatched yet');
      const { settleOnSuspend, ...options } = waitOptions ?? {};
      if (!settleOnSuspend) return manager.waitForNextTask([taskId], options);
      const answered = answeredSuspension;
      return manager.waitForNextTask([taskId], {
        ...options,
        settlesOn: task => task.status === 'suspended' && task.suspendedAt?.getTime() !== answered,
      });
    },
  };
}
