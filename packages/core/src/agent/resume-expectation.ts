import { createHash } from 'node:crypto';
import { ErrorCategory, ErrorDomain, MastraError } from '../error';
import type { WorkflowRunState } from '../workflows/types';
import { stableStringify } from './message-list/cache/stable-stringify';
import { getSuspendedToolCalls } from './suspended-run-snapshot';

/**
 * Internal resume option: a check of the suspend payload the resume expects the
 * tool call to be paused on. The resume is refused, before it takes the run,
 * when the run is paused on a payload the check rejects.
 *
 * A symbol key, so it can't arrive through serialized input, and an option of
 * one resume call, so it never outlives that call.
 */
export const EXPECTED_SUSPENSION = Symbol.for('mastra.agent.resume.expectedSuspension');

export type ExpectedSuspension = (suspendPayload: unknown) => boolean;

export function expectedSuspensionOf(options: unknown): ExpectedSuspension | undefined {
  const expected = (options as { [EXPECTED_SUSPENSION]?: unknown } | undefined)?.[EXPECTED_SUSPENSION];
  return typeof expected === 'function' ? (expected as ExpectedSuspension) : undefined;
}

/**
 * Refuse a resume whose tool call isn't paused on the suspension `options` expects.
 * Call it on the snapshot the resume's claim is bound to, before the claim.
 */
export function assertExpectedSuspension(args: {
  options: unknown;
  snapshot: WorkflowRunState | null | undefined;
  toolCallId: string | undefined;
  agentName: string;
  runId: string;
}): void {
  const expected = expectedSuspensionOf(args.options);
  if (!expected) return;
  const { snapshot, toolCallId, agentName, runId } = args;
  if (snapshot?.status !== 'suspended') {
    // Another resume is running the run: its pause may still come back.
    throw new MastraError({
      id: 'AGENT_RESUME_ALREADY_CLAIMED',
      domain: ErrorDomain.AGENT,
      category: ErrorCategory.USER,
      text: `Agent "${agentName}" cannot resume run "${runId}" because another resume of it is running.`,
      details: { agentName, runId, toolCallId: toolCallId ?? '', status: snapshot?.status ?? 'unknown' },
    });
  }
  if (!pausedAsExpected(snapshot, toolCallId, expected)) throw suspensionChangedError({ agentName, runId, toolCallId });
}

/** Whether `snapshot` holds `toolCallId` paused on a payload `expected` accepts, whatever the run's status. */
export function pausedAsExpected(
  snapshot: WorkflowRunState,
  toolCallId: string | undefined,
  expected: ExpectedSuspension,
): boolean {
  const pausedCall = getSuspendedToolCalls(snapshot).find(call => call.toolCallId === toolCallId);
  return !!pausedCall && expected(pausedCall.suspendPayload);
}

/**
 * The identity of the suspension `toolCallId` is paused on in `snapshot`: a digest of its suspend
 * payload, key order aside. A resume that expects a pause only accepts payloads carrying the
 * clicked button, and every channel card pause draws fresh random button tags, so two such
 * suspensions never share an identity even when they share a timestamp.
 */
export function suspensionIdentityOf(snapshot: WorkflowRunState, toolCallId: string | undefined): string | undefined {
  const pausedCall = getSuspendedToolCalls(snapshot).find(call => call.toolCallId === toolCallId);
  if (!pausedCall) return undefined;
  return createHash('sha256')
    .update(stableStringify(pausedCall.suspendPayload ?? null))
    .digest('hex');
}

/** A resume that expects a pause can only be bound to it on storage that updates runs atomically. */
export function expectedSuspensionUnsupportedError(args: {
  agentName: string;
  runId: string;
  toolCallId: string | undefined;
}) {
  const { agentName, runId, toolCallId } = args;
  return new MastraError({
    id: 'AGENT_RESUME_EXPECTED_SUSPENSION_UNSUPPORTED',
    domain: ErrorDomain.AGENT,
    category: ErrorCategory.USER,
    text: `Agent "${agentName}" did not resume run "${runId}": the configured workflow storage does not support concurrent updates, so it cannot make sure this resume answers the pause it was made for. Use a storage adapter that supports concurrent updates to resume paused tools from channel buttons.`,
    details: { agentName, runId, toolCallId: toolCallId ?? '' },
  });
}

export function suspensionChangedError(args: { agentName: string; runId: string; toolCallId: string | undefined }) {
  const { agentName, runId, toolCallId } = args;
  return new MastraError({
    id: 'AGENT_RESUME_SUSPENSION_CHANGED',
    domain: ErrorDomain.AGENT,
    category: ErrorCategory.USER,
    text: `Agent "${agentName}" did not resume run "${runId}": tool call "${toolCallId ?? ''}" is no longer paused where this resume expected.`,
    details: { agentName, runId, toolCallId: toolCallId ?? '' },
  });
}
