import { featureFlags, isSupportRollout } from '../../configs/feature-flags.ts';
import { RequestContext } from '@mastra/core/request-context';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import {
  supportAgentIdSchema,
  supportRequestResultSchema,
  supportRouteSchema,
  supportRouter,
} from '../../configs/support-routing.ts';
import { agentMessageSchema } from '../core/agent-router.ts';
import type { FlagDefinition } from '../core/feature-flags/flag-definitions.ts';
import { checkCriticalFlag } from '../core/feature-flags/posthog.ts';
import { criticalReasons, type CriticalAdmission } from '../core/feature-flags/critical-control.ts';
import {
  createProtectedActionContext,
  stoppedBy,
  supportWorkflowIds,
  supportWorkflowIdSchema,
} from '../core/feature-flags/protected-actions.ts';
import {
  fallbackReasons,
  type FlagExecution,
  type FlagSnapshot,
  type FlagSubject,
} from '../core/feature-flags/resolver.ts';
import { recordProtectedAction, startReleaseTelemetry } from '../core/observability.ts';

export const supportInputSchema = z.strictObject({
  message: agentMessageSchema,
  pauseBeforeResponse: z.boolean().optional(),
});
const decisionSchema = z.discriminatedUnion('source', [
  z.strictObject({
    source: z.literal('provider'),
    value: z.union([z.boolean(), z.string()]),
    payload: z.unknown().optional(),
  }),
  z.strictObject({
    source: z.literal('default'),
    value: z.union([z.boolean(), z.string()]),
    reason: z.enum(fallbackReasons),
  }),
]);
const snapshotShape = z.strictObject({
  evaluatedAt: z.iso.datetime(),
  decisions: z.record(z.string(), decisionSchema),
});
const snapshotSchema = snapshotShape.superRefine((snapshot, ctx) => {
  if (!isSupportSnapshotShape(snapshot)) {
    ctx.addIssue({ code: 'custom', path: ['decisions'], message: 'Invalid support flag decisions.', continue: false });
  }
}) as z.ZodType<z.infer<typeof snapshotShape> & FlagSnapshot, z.input<typeof snapshotShape>>;
const checkpointFields = z.strictObject({
  userId: z.string().min(1),
  organizationId: z.string().min(1).optional(),
  agentId: supportAgentIdSchema,
  snapshot: snapshotSchema,
});
const legacyCheckpointSchema = checkpointFields.extend({ version: z.literal(1) }).superRefine(validateCheckpointRoute);
const checkpointSchema = checkpointFields
  .extend({ version: z.literal(2), workflowId: supportWorkflowIdSchema })
  .superRefine(validateCheckpointRoute);
const auditSchema = z.strictObject({
  workflowId: supportWorkflowIdSchema,
  checkpoint: z.enum(['workflow-response', 'document-analysis']),
  action: z.enum(['completed', 'blocked']),
  reason: z.enum(criticalReasons),
});
const stateSchema = z.strictObject({
  checkpoint: z.union([legacyCheckpointSchema, checkpointSchema]).optional(),
  audit: auditSchema.optional(),
});
const assignmentSchema = z.strictObject({ message: agentMessageSchema, workflowId: supportWorkflowIdSchema });
export const supportWorkflowResultSchema = supportRequestResultSchema;
const implementationResultSchema = z.strictObject({ result: supportWorkflowResultSchema, audit: auditSchema });
type Checkpoint = z.infer<typeof checkpointSchema>;

// Boot recovery cannot reconstruct the process-local subject and dispatch.
const supportWorkflowOptions = { autoRestartActiveRuns: false };

// A serialized context cannot supply a subject or mint an implementation dispatch.
const subjects = new WeakMap<object, { subject: FlagSubject; dispatch?: Checkpoint; execution?: FlagExecution }>();
/** Binds the server-selected subject to a workflow invocation using a process-local reference. */
export function createSupportWorkflowContext(subject: FlagSubject, context = new RequestContext<unknown>()) {
  const reference = {};
  subjects.set(reference, {
    subject: Object.freeze({
      ...subject,
      personProperties: subject.personProperties ? Object.freeze({ ...subject.personProperties }) : undefined,
      organizationProperties: subject.organizationProperties
        ? Object.freeze({ ...subject.organizationProperties })
        : undefined,
    }),
  });
  context.set('supportSubject', reference);
  return context;
}
function requireAuthority(context: RequestContext) {
  const reference = context.get('supportSubject');
  const authority = typeof reference === 'object' && reference !== null ? subjects.get(reference) : undefined;
  if (!authority) throw new Error('A trusted support subject is required.');
  return authority;
}
function isSupportSnapshotShape(snapshot: z.infer<typeof snapshotShape>): boolean {
  const definitions = Object.values(featureFlags).filter(isSupportRollout);
  if (Object.keys(snapshot.decisions).length !== definitions.length) return false;
  return definitions.every((flag: FlagDefinition) => {
    const decision = snapshot.decisions[flag.key];
    if (!decision || !flag.isValue(decision.value)) return false;
    if (decision.source === 'default') return decision.value === flag.defaultValue;
    return !Object.hasOwn(decision, 'payload') || flag.parsePayload?.(decision.payload) !== undefined;
  });
}
function validateCheckpointRoute(
  checkpoint: z.infer<typeof checkpointFields> & { workflowId?: z.infer<typeof supportWorkflowIdSchema> },
  ctx: z.RefinementCtx,
) {
  const route = supportRouter.select(checkpoint.snapshot);
  if (route.agentId !== checkpoint.agentId) {
    ctx.addIssue({ code: 'custom', path: ['agentId'], message: 'Agent does not match the support flag decisions.' });
  }
  if (
    checkpoint.workflowId !== undefined &&
    supportWorkflowIds[route.decisions.workflowVariant] !== checkpoint.workflowId
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['workflowId'],
      message: 'Workflow does not match the support flag decisions.',
    });
  }
}
function selectedWorkflow(snapshot: FlagSnapshot) {
  return supportWorkflowIds[supportRouter.select(snapshot).decisions.workflowVariant];
}
/**
 * Validates the saved assignment and its owner, upgrading legacy checkpoints with the derived workflow
 * ID.
 */
function restoreAssignment(state: unknown, subject: FlagSubject): Checkpoint {
  const checkpoint = stateSchema.safeParse(state).data?.checkpoint;
  if (!checkpoint || checkpoint.userId !== subject.userId || checkpoint.organizationId !== subject.organizationId)
    throw new Error('The stored support assignment is invalid for this run.');
  return checkpoint.version === 2
    ? checkpoint
    : checkpointSchema.parse({ ...checkpoint, version: 2, workflowId: selectedWorkflow(checkpoint.snapshot) });
}

// Preserve this ID, index, input, resume and suspend contracts for native version-1 runs.
const respond = createStep({
  id: 'respond-to-support-request',
  inputSchema: supportInputSchema,
  outputSchema: assignmentSchema,
  stateSchema,
  resumeSchema: z.strictObject({ proceed: z.literal(true) }),
  suspendSchema: supportRouteSchema,
  retries: 0,
  execute: async ({
    mastra,
    inputData,
    requestContext,
    resume,
    getState,
    setState,
    suspend,
    tracingContext,
    abortSignal,
  }) => {
    const authority = requireAuthority(requestContext);
    const { subject } = authority;
    const stored = await getState();
    let checkpoint: Checkpoint;
    if (resume) {
      authority.execution = undefined;
      checkpoint = restoreAssignment(stored, subject);
      if (stored.audit) throw new Error('This workflow action has already reached an outcome.');
    } else {
      if (Object.keys(stored).length) throw new Error('Initial support state must be empty.');
      const execution = await supportRouter.evaluate(subject, abortSignal);
      abortSignal.throwIfAborted();
      const { snapshot } = execution;
      const route = supportRouter.select(snapshot);
      checkpoint = {
        version: 2,
        userId: subject.userId,
        organizationId: subject.organizationId,
        agentId: route.agentId,
        workflowId: supportWorkflowIds[route.decisions.workflowVariant],
        snapshot,
      };
      if (inputData.pauseBeforeResponse) {
        await setState({ checkpoint });
        startReleaseTelemetry(mastra, snapshot, route.agentId, tracingContext, checkpoint.workflowId).finish(
          'suspended',
        );
        return suspend(route);
      }
      authority.execution = execution;
    }
    // The native transition persists this state before entering either implementation.
    await setState({ checkpoint });
    authority.dispatch = checkpoint;
    return { message: inputData.message, workflowId: checkpoint.workflowId };
  },
});

function implementation(variant: 'stable' | 'beta') {
  const id = supportWorkflowIds[variant];
  const inputSchema = assignmentSchema.extend({ workflowId: z.literal(id) });
  const action = createStep({
    id: `${id}-response`,
    inputSchema,
    outputSchema: implementationResultSchema,
    retries: 0,
    execute: async ({ mastra, inputData, requestContext, abortSignal, tracingContext }) => {
      const authority = requireAuthority(requestContext);
      // The checkpoint stays in persisted state and this one-use server authority.
      // Native step data carries only the message and bounded implementation ID.
      const checkpoint = restoreAssignment({ checkpoint: authority.dispatch }, authority.subject);
      if (checkpoint.workflowId !== id) {
        throw new Error('A protected workflow dispatch is required.');
      }
      authority.dispatch = undefined;
      const execution = authority.execution;
      authority.execution = undefined;
      const snapshot = execution?.snapshot ?? checkpoint.snapshot;
      const route = supportRouter.select(snapshot);
      const audit: z.infer<typeof auditSchema> = {
        workflowId: id,
        checkpoint: 'workflow-response',
        action: 'completed',
        reason: variant === 'beta' ? ('permit' as const) : ('not-required' as const),
      };
      let admission: CriticalAdmission | undefined;
      if (variant === 'beta') {
        admission = await checkCriticalFlag(featureFlags.betaRuntimeEnabled, authority.subject, {
          signal: abortSignal,
        });
        if (admission.outcome !== 'allowed') {
          recordProtectedAction(mastra, admission, 'workflow-response', id, tracingContext);
          startReleaseTelemetry(mastra, snapshot, route.agentId, tracingContext, id).finish('blocked');
          return {
            result: { ...route, stop: stoppedBy(admission) },
            audit: {
              workflowId: id,
              checkpoint: 'workflow-response' as const,
              action: 'blocked' as const,
              reason: admission.reason,
            },
          };
        }
      }
      const message =
        variant === 'beta'
          ? `Support request:\n${inputData.message}\n\nIdentify the most likely cause and give a way to verify it.`
          : inputData.message;
      const generationContext = createProtectedActionContext(snapshot, authority.subject, id);
      try {
        abortSignal.throwIfAborted();
        const result = await supportRouter.generate(mastra, message, execution ?? snapshot, tracingContext, {
          subject: authority.subject,
          abortSignal,
          requestContext: generationContext,
        });
        if ('stop' in result)
          return {
            result,
            audit: {
              ...audit,
              checkpoint: 'document-analysis' as const,
              action: 'blocked' as const,
              reason: result.stop.reason,
            },
          };
        recordProtectedAction(
          mastra,
          admission ?? {
            outcome: 'skipped',
            reason: 'not-required',
            mode: 'skipped',
            boundary: 'checkpoint',
            durationMs: 0,
          },
          'workflow-response',
          id,
          tracingContext,
        );
        return { result, audit };
      } catch (error) {
        if (!abortSignal.aborted) throw error;
        const cancelled = {
          outcome: 'uncertain' as const,
          reason: 'cancelled' as const,
          mode: admission?.mode ?? ('skipped' as const),
          boundary: 'checkpoint' as const,
          durationMs: admission?.durationMs ?? 0,
        };
        recordProtectedAction(mastra, cancelled, 'workflow-response', id, tracingContext);
        return {
          result: { ...route, stop: stoppedBy(cancelled) },
          audit: { ...audit, action: 'blocked' as const, reason: 'cancelled' as const },
        };
      }
    },
  });
  return createWorkflow({ id, inputSchema, outputSchema: implementationResultSchema, options: supportWorkflowOptions })
    .then(action)
    .commit();
}
export const supportWorkflowStable = implementation('stable');
export const supportWorkflowBeta = implementation('beta');

const retainOutcome = createStep({
  id: 'retain-support-outcome',
  inputSchema: z.record(z.string(), implementationResultSchema.optional()).superRefine((outcomes, ctx) => {
    for (const [workflowId, outcome] of Object.entries(outcomes)) {
      if (outcome && outcome.audit.workflowId !== workflowId) {
        ctx.addIssue({
          code: 'custom',
          path: [workflowId, 'audit', 'workflowId'],
          message: 'Audit workflow ID must match the outcome key.',
        });
      }
    }
  }),
  outputSchema: supportWorkflowResultSchema,
  stateSchema,
  retries: 0,
  execute: async ({ inputData, getState, setState, requestContext }) => {
    const state = await getState();
    const checkpoint = restoreAssignment(state, requireAuthority(requestContext).subject);
    const outcome = inputData[checkpoint.workflowId];
    if (!outcome) throw new Error('A workflow outcome is required.');
    await setState({ ...state, audit: outcome.audit });
    return outcome.result;
  },
});

/**
 * Persists the initial assignment, dispatches the selected workflow and retains its audited outcome.
 * Steps validate persisted state so Studio only asks for the public workflow input.
 */
export const supportWorkflow = createWorkflow({
  id: 'support-workflow',
  inputSchema: supportInputSchema,
  outputSchema: supportWorkflowResultSchema,
  options: supportWorkflowOptions,
})
  .then(respond)
  .branch([
    [async ({ inputData }) => inputData.workflowId === supportWorkflowIds.stable, supportWorkflowStable],
    [async ({ inputData }) => inputData.workflowId === supportWorkflowIds.beta, supportWorkflowBeta],
  ])
  .then(retainOutcome)
  .commit();
