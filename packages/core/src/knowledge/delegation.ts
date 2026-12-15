import { toStandardSchema } from '../schema';
import { KnowledgeConflictError } from '../storage/domains/knowledge';
import { isJsonValue } from '../storage/domains/knowledge/json';
import type { KnowledgeActionBinding, KnowledgePage } from '../storage/domains/knowledge/pages';
import type { KnowledgeActions } from './bindings';
import { knowledgeRoleAtLeast } from './declarations';
import type { KnowledgeActionContext } from './dispatch';
import type { KnowledgeRun } from './run';

/** One hop and one submission. Child results never become caller-visible output. */
export function boundedDelegation(
  grant: NonNullable<KnowledgeActionBinding['delegate']>,
  registry: KnowledgeActions,
  page: KnowledgePage,
  context: KnowledgeActionContext,
  submission: NonNullable<KnowledgeActionContext['submission']>,
  current: () => Promise<{ run: KnowledgeRun; page: KnowledgePage } | undefined>,
) {
  const callerIdentity = structuredClone(context.caller);
  let state: 'fresh' | 'running' | 'done' | 'failed' = 'fresh';
  let deadline = Math.min(context.deadline, grant.expiresAt);
  const refuse = (): never => {
    state = 'failed';
    throw new KnowledgeConflictError('delegation');
  };
  const live = () => {
    if (context.signal.aborted || !(Date.now() < deadline)) refuse();
  };
  return {
    async invoke(args: Record<string, unknown>) {
      if (state !== 'fresh' || isJsonValue(args, 32) !== true) return refuse();
      state = 'running';
      live();
      const caller = await current();
      if (!caller || caller.page.version !== page.version) return refuse();
      const recipient = caller.page.actionBindings?.find(b => b.id === grant.bindingId);
      if (!recipient?.acceptsDelegation || recipient.pageId !== page.id || recipient.execution || recipient.delegate)
        return refuse();
      const { run } = caller;
      const role = await run.runtime.pageRoleOn(run.principals, await run.scopeOf(page), page);
      const action = registry.resolve(recipient);
      if (!action || !knowledgeRoleAtLeast(role, recipient.minimumRole)) return refuse();
      deadline = Math.min(deadline, Date.now() + action.timeoutMs);
      const input = await toStandardSchema(action.inputSchema)['~standard'].validate(args);
      if (input.issues) return refuse();
      live();
      const result = await action.execute({
        ...context,
        caller: callerIdentity,
        deadline,
        args: input.value,
        bindingId: recipient.id,
        config: structuredClone(recipient.config),
        submission,
      });
      const output = await toStandardSchema(action.outputSchema)['~standard'].validate(result);
      if (output.issues || isJsonValue(output.value, 32) !== true || state !== 'running') return refuse();
      live();
      state = 'done';
    },
    check() {
      if (state !== 'done') refuse();
      live();
    },
  };
}
