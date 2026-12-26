import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { toStandardSchema } from '../schema';
import { KnowledgeConflictError } from '../storage/domains/knowledge';
import { isJsonValue } from '../storage/domains/knowledge/json';
import type { KnowledgePage } from '../storage/domains/knowledge/pages';
import type { DataChunkType } from '../stream/types';
import type { ToolStream } from '../tools/stream';
import type { KnowledgeActions } from './bindings';
import { knowledgeRoleAtLeast } from './declarations';
import { boundedDelegation } from './delegation';
import { executionScope } from './execution-scope';
import { OwnerOutcomePending } from './owner-transport';
import { KnowledgeNotFoundError } from './run';
import type { KnowledgeRun, KnowledgeRunContext } from './run';
import type { KnowledgeSchemaRuntime } from './schema-runtime';

export interface KnowledgeCallInput {
  ref: string;
  action?: string;
  args: Record<string, unknown>;
  reason: string;
}

export interface KnowledgeActionContext {
  delegate?: (args: Record<string, unknown>) => Promise<void>;
  args: unknown;
  reason: string;
  pageId: string;
  bindingId: string;
  invocationId: string;
  caller: {
    principals: readonly string[];
    agentId?: string;
    resourceId?: string;
    threadId?: string;
    runId?: string;
    toolCallId?: string;
  };
  config: Record<string, unknown>;
  signal: AbortSignal;
  deadline: number;
  submission?: { stage(targetId: string, expectedVersion: number, body: string): void };
  knowledge: { read(ref: string): Promise<unknown> };
  /**
   * Streams transient progress to the caller while the action runs. Access is rechecked before each
   * chunk; losing it stops the action. Never rejects. Absent when the caller has no stream, for
   * delegated actions, and on remote owners.
   */
  writer?: { custom(chunk: DataChunkType): Promise<void> };
}

type Refusal = 'not_found' | 'unavailable' | 'invalid_input' | 'invalid_output' | 'conflict' | 'cancelled';

// Only the submitted page's own body projection and version may change. Keep
// comparing nested inputs (notes, children, etc.) and require a fresh scoped read.
function comparableInput(value: unknown, target: KnowledgePage | undefined, version: number | undefined) {
  if (!target || !value || typeof value !== 'object' || !('page' in value)) return value;
  const page = value.page;
  if (
    !page ||
    typeof page !== 'object' ||
    !('id' in page) ||
    page.id !== target.id ||
    !('version' in page) ||
    page.version !== version
  )
    return value;
  const metadata = Object.fromEntries(
    Object.entries(page).filter(
      ([key]) => !['version', 'body', 'lines', 'range', 'lineCount', 'outline'].includes(key),
    ),
  );
  const more =
    'more' in value && Array.isArray(value.more)
      ? value.more.filter(message => typeof message !== 'string' || !message.startsWith('body:'))
      : [];
  return { ...value, page: metadata, more };
}

export async function dispatchKnowledgeAction(
  registry: KnowledgeActions,
  input: KnowledgeCallInput,
  start: (tx?: KnowledgeRun['storage']) => Promise<KnowledgeRun>,
  read: (ref: string) => Promise<unknown>,
  schemas: KnowledgeSchemaRuntime | undefined,
  indexSubmission: (page: KnowledgePage) => Promise<void>,
  context?: KnowledgeRunContext & {
    abortSignal?: AbortSignal;
    agent?: { runId?: string; toolCallId?: string };
    writer?: Pick<ToolStream, 'custom'>;
  },
) {
  const invocationId = randomUUID();
  let committing = false;
  const pending = () => ({ status: 'pending' as const, invocationId });
  const refuse = (code: Refusal) => ({ status: 'refused' as const, code, invocationId });
  const lookup = async () => {
    const run = await start();
    // A name or path can be reused. Dispatch only the stable ID emitted by discovery.
    const page = await run.storage.getPage({ id: input.ref, read: run.directRead });
    if (!page || page.deletedAt || !(await run.canReadPage(page))) return;
    const binding = page.actionBindings?.find(b => b.pageId === page.id && b.action === (input.action ?? null));
    if (!binding) return;
    const role = await run.runtime.pageRoleOn(run.principals, await run.scopeOf(page), page);
    if (!knowledgeRoleAtLeast(role, binding.minimumRole)) return;
    return { binding, page, principals: run.principals, run };
  };
  if (!input.reason.trim() || isJsonValue(input.args, 32) !== true) return refuse('invalid_input');
  if (context?.abortSignal?.aborted) return refuse('cancelled');
  try {
    const initial = await lookup();
    if (!initial) return refuse('not_found');
    const { binding, page, principals } = initial;
    const action = registry.resolve(binding);
    if (!action) return refuse('unavailable');
    const controller = new AbortController();
    const signal = context?.abortSignal ? AbortSignal.any([context.abortSignal, controller.signal]) : controller.signal;
    const deadline = Date.now() + action.timeoutMs;
    const current = async () => {
      const live = await lookup();
      return live &&
        live.binding.id === binding.id &&
        live.page.scopeId === page.scopeId &&
        live.page.parentId === page.parentId &&
        registry.resolve(live.binding) === action &&
        live.principals.length === principals.length &&
        live.principals.every(p => principals.includes(p))
        ? live
        : undefined;
    };
    const cancelled = new Promise<false>(resolve => {
      if (signal.aborted) resolve(false);
      else signal.addEventListener('abort', () => resolve(false), { once: true });
    });
    let revoked = false;
    const stopped = () => refuse(revoked ? 'conflict' : 'cancelled');
    let streaming = true;
    let streamed: Promise<void> = Promise.resolve();
    const stream = context?.writer;
    // Chunks stay in order, and each is sent only while the caller still holds the action.
    const writer = stream && {
      custom: (chunk: DataChunkType) => {
        if (!streaming) return Promise.resolve();
        return (streamed = streamed.then(async () => {
          try {
            if (signal.aborted) return;
            if (!(await current())) {
              revoked = true;
              controller.abort();
              return;
            }
            if (!signal.aborted) await stream.custom({ ...chunk, transient: true });
          } catch {
            // Progress is best effort. The final result has its own access checks.
          }
        }));
      },
    };
    let routing = false;
    let projected = false;
    const project = async (updated: KnowledgePage) => {
      projected = true;
      const indexing = indexSubmission(updated);
      // A provider may stall, but a durable receipt is already available.
      await Promise.race([indexing, cancelled]);
    };
    const invoke = async () => {
      const parsed = await toStandardSchema(action.inputSchema)['~standard'].validate(input.args);
      if (parsed.issues) return refuse('invalid_input');
      if ((await current())?.page.version !== page.version) return refuse('conflict');
      signal.throwIfAborted();
      const { agentId, resourceId, threadId, runId, toolCallId } = context?.agent ?? {};
      const inputs: { ref: string; value: unknown }[] = [];
      const scoped =
        binding.execution &&
        executionScope(initial.run, binding, binding.execution, page, invocationId, signal, schemas);
      const actionContext: KnowledgeActionContext = {
        args: parsed.value,
        reason: input.reason.trim(),
        pageId: page.id,
        bindingId: binding.id,
        invocationId,
        deadline,
        signal,
        config: structuredClone(binding.config),
        caller: { principals: [...principals], agentId, resourceId, threadId, runId, toolCallId },
        knowledge: {
          read: async ref => {
            signal.throwIfAborted();
            if (!(await current())) throw new Error('Action no longer authorized.');
            signal.throwIfAborted();
            const value = await read(ref);
            signal.throwIfAborted();
            inputs.push({ ref, value: structuredClone(value) });
            return value;
          },
        },
      };
      const nested =
        binding.delegate && scoped
          ? boundedDelegation(binding.delegate, registry, page, actionContext, scoped.submission, current)
          : undefined;
      if (binding.owner !== undefined && !registry.ownerTransport) return refuse('unavailable');
      routing = binding.owner !== undefined && !!registry.ownerTransport?.recovery;
      const output =
        binding.owner !== undefined && registry.ownerTransport
          ? await registry.ownerTransport.dispatch(
              binding,
              actionContext,
              async () => (await current())?.page.version === page.version,
            )
          : await action.execute({
              ...actionContext,
              ...(writer ? { writer } : {}),
              ...(nested ? { delegate: nested.invoke } : scoped ? { submission: scoped.submission } : {}),
            });
      routing = false;
      streaming = false;
      await Promise.race([streamed, cancelled]);
      if (signal.aborted && binding.owner && registry.ownerTransport?.recovery) return pending();
      scoped?.seal();
      nested?.check();
      const result = await toStandardSchema(action.outputSchema)['~standard'].validate(output);
      if (result.issues || isJsonValue(result.value, 32) !== true) return refuse('invalid_output');
      const inputsCurrent = async (updated?: KnowledgePage) => {
        for (const { ref, value } of inputs) {
          signal.throwIfAborted();
          try {
            const fresh = await read(ref);
            if (
              !isDeepStrictEqual(
                comparableInput(value, updated, updated && updated.version - 1),
                comparableInput(fresh, updated, updated?.version),
              )
            )
              return false;
          } catch (error) {
            if (error instanceof KnowledgeNotFoundError) return false;
            throw error;
          }
        }
        return true;
      };
      if (!(await inputsCurrent())) return refuse('conflict');
      if (!(await current())) return refuse('conflict');
      if (scoped) {
        signal.throwIfAborted();
        committing = true;
        let updated: KnowledgePage | undefined;
        try {
          updated = await scoped.commit(start, nested);
          if (updated) await project(updated);
          if (signal.aborted) return pending();
        } catch (error) {
          if (!(error instanceof KnowledgeConflictError)) return pending();
          committing = false;
          throw error;
        }
        // Indexing can outlive access to inputs even when the binding is still callable.
        if (!(await Promise.race([inputsCurrent(updated), cancelled]))) return pending();
        if (!(await Promise.race([current(), cancelled])) || signal.aborted) return pending();
      }
      return { status: 'success' as const, invocationId, result: result.value };
    };
    const timer = setTimeout(() => controller.abort(), action.timeoutMs);
    try {
      if (signal.aborted) return refuse('cancelled');
      const outcome = await Promise.race([
        invoke().catch(error => {
          if (committing || error instanceof OwnerOutcomePending) return pending();
          if (error instanceof KnowledgeConflictError) return refuse('conflict');
          return signal.aborted ? stopped() : refuse('unavailable');
        }),
        new Promise<ReturnType<typeof refuse>>(resolve =>
          signal.addEventListener(
            'abort',
            () => {
              // Once a write starts, settle its transaction before deciding what to report.
              if (!committing && !routing) resolve(stopped());
            },
            { once: true },
          ),
        ),
      ]);
      if (projected && outcome.status === 'pending') return outcome;
      if (binding.execution && outcome.status !== 'success') {
        const refusal = outcome.status === 'refused' ? outcome : signal.aborted ? stopped() : refuse('unavailable');
        try {
          const targetId = binding.execution.targetId;
          const resolution = await initial.run.storage.transaction(async tx => {
            const ledger = tx.coordination;
            if (!ledger) return { outcome: pending() };
            if (await ledger.read(`receipt:${invocationId}`)) {
              const repair = projected ? undefined : await tx.getPage({ id: targetId, read: 'all' });
              return { outcome: pending(), repair };
            }
            const recorded = await ledger.insert(
              `execution-refusal:${invocationId}`,
              JSON.stringify({
                caller: JSON.stringify(principals),
                bindingId: binding.id,
                executor: `binding:${binding.delegate?.bindingId ?? binding.id}`,
                code: refusal.code,
              }),
            );
            return { outcome: recorded ? refusal : pending() };
          });
          if (resolution.repair) await project(resolution.repair);
          return resolution.outcome;
        } catch {
          return pending();
        }
      }
      return outcome;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  } catch (error) {
    if (error instanceof KnowledgeConflictError) return refuse('conflict');
    return refuse(context?.abortSignal?.aborted ? 'cancelled' : 'unavailable');
  }
}
