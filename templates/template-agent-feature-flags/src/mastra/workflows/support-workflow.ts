import { RequestContext } from '@mastra/core/request-context';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { flagCatalog, supportFlags } from '../../configs/feature-flags.ts';
import {
  supportAgentIdSchema,
  supportResultSchema,
  supportRouteSchema,
  supportRouter,
} from '../../configs/support-routing.ts';
import { agentMessageSchema } from '../agent-router.ts';
import type { FlagDefinition } from '../feature-flags/flag-definitions.ts';
import { fallbackReasons, type FlagSnapshot, type FlagSubject } from '../feature-flags/resolver.ts';
import { startReleaseTelemetry } from '../observability.ts';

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

const snapshotSchema = z.strictObject({
  evaluatedAt: z.iso.datetime(),
  decisions: z.record(z.string(), decisionSchema),
});

const checkpointSchema = z.strictObject({
  version: z.literal(1),
  userId: z.string().min(1),
  organizationId: z.string().min(1).optional(),
  agentId: supportAgentIdSchema,
  snapshot: snapshotSchema,
});

const stateSchema = z.strictObject({ checkpoint: checkpointSchema.optional() });

// The runtime context carries an opaque reference. A serialized copy cannot supply a subject.
const subjects = new WeakMap<object, FlagSubject>();

export function createSupportWorkflowContext(subject: FlagSubject, context = new RequestContext<unknown>()) {
  const reference = {};
  subjects.set(reference, subject);
  context.set('supportSubject', reference);
  return context;
}

function requireSubject(context: RequestContext): FlagSubject {
  const reference = context.get('supportSubject');
  const subject = typeof reference === 'object' && reference !== null ? subjects.get(reference) : undefined;
  if (!subject) throw new Error('A trusted support subject is required.');
  return subject;
}

function isSupportSnapshot(
  snapshot: z.infer<typeof snapshotSchema>,
): snapshot is z.infer<typeof snapshotSchema> & FlagSnapshot {
  const keys = Object.values(supportFlags);
  if (Object.keys(snapshot.decisions).length !== keys.length) return false;

  return keys.every(key => {
    const flag: FlagDefinition = flagCatalog[key];
    const decision = snapshot.decisions[key];
    if (!decision || !flag.isValue(decision.value)) return false;
    if (decision.source === 'default') return decision.value === flag.defaultValue;
    return !Object.hasOwn(decision, 'payload') || flag.parsePayload?.(decision.payload) !== undefined;
  });
}

function restoreAssignment(state: unknown, subject: FlagSubject): FlagSnapshot {
  const parsed = stateSchema.safeParse(state);
  const checkpoint = parsed.data?.checkpoint;
  if (
    !checkpoint ||
    checkpoint.userId !== subject.userId ||
    checkpoint.organizationId !== subject.organizationId ||
    !isSupportSnapshot(checkpoint.snapshot) ||
    supportRouter.select(checkpoint.snapshot).agentId !== checkpoint.agentId
  ) {
    throw new Error('The stored support assignment is invalid for this run.');
  }
  return checkpoint.snapshot;
}

function workflowPrompt(message: string, snapshot: FlagSnapshot): string {
  if (supportRouter.select(snapshot).decisions.workflowVariant === 'beta') {
    return `Support request:\n${message}\n\nIdentify the most likely cause and give a way to verify it.`;
  }
  return message;
}

const respond = createStep({
  id: 'respond-to-support-request',
  inputSchema: supportInputSchema,
  outputSchema: supportResultSchema,
  stateSchema,
  resumeSchema: z.strictObject({ proceed: z.literal(true) }),
  suspendSchema: supportRouteSchema,
  execute: async ({ mastra, inputData, requestContext, resume, getState, setState, suspend, tracingContext }) => {
    const subject = requireSubject(requestContext);
    const { message, pauseBeforeResponse } = inputData;

    if (resume) {
      const snapshot = restoreAssignment(await getState(), subject);
      return supportRouter.generate(mastra, workflowPrompt(message, snapshot), snapshot, tracingContext);
    }

    const execution = await supportRouter.evaluate(subject);
    const { snapshot } = execution;
    const route = supportRouter.select(snapshot);
    await setState({
      checkpoint: checkpointSchema.parse({
        version: 1,
        userId: subject.userId,
        organizationId: subject.organizationId,
        agentId: route.agentId,
        snapshot,
      }),
    });

    if (pauseBeforeResponse) {
      // The pause shows the model assignment while its original evaluation can still report exposure.
      execution.consume(supportFlags.experimentalModel);
      startReleaseTelemetry(mastra, snapshot, route.agentId, tracingContext).finish('suspended');
      return suspend(route);
    }

    return supportRouter.generate(mastra, workflowPrompt(message, snapshot), execution, tracingContext);
  },
});

// Keep checkpoint validation on the step so Studio builds the run form from support input.
export const supportWorkflow = createWorkflow({
  id: 'support-workflow',
  inputSchema: supportInputSchema,
  outputSchema: supportResultSchema,
})
  .then(respond)
  .commit();
