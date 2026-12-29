import { AsyncLocalStorage } from 'node:async_hooks';

import { BOARD_IDENTIFIER_RE, MAX_BOARD_IDENTIFIER_LENGTH } from '@internal/factory-contract';
import type { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { BoardDefinition, BoardPhase } from '../boards/index.js';
import { phaseOutcomes } from '../boards/phase-outcomes.js';
import type { IntegrationTools } from '../integrations/base.js';
import type { Card, FactoryRunBindingRecord } from '../storage/domains/work-items/base.js';
import { exitOutcome } from './exit-result.js';

export const SELF_REVIEW_TOOL = 'factory_self_review';

const MAX_REASON_LENGTH = 1_000;
const MAX_DETAILS_LENGTH = 20_000;

/** What a Factory tool's execute gets: the call's request context and its agent run. */
export interface ToolExecution {
  requestContext: RequestContext;
  agent?: { toolCallId?: string; runId?: string };
}

/** The card a session works, in the working phase it works it in. */
export interface BoundPhase {
  binding: FactoryRunBindingRecord;
  item: Card;
  board: BoardDefinition<string, string>;
  stage: string;
  phase: Extract<BoardPhase<string>, { kind: 'working' }>;
}

/** Opens the session's change request, as source_control_create_change_request does. */
export type OpenChangeRequest = (
  input: { title: string; body?: string; headSha: string },
  execution: ToolExecution,
) => Promise<{ id: string | number; url: string }>;

const clamped = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .transform(value => (value.length <= max ? value : `${value.slice(0, max - 1)}…`));

const inputSchema = z
  .object({
    outcome: z
      .string()
      .max(MAX_BOARD_IDENTIFIER_LENGTH)
      .regex(BOARD_IDENTIFIER_RE)
      .describe("The outcome this review reports: one of this phase's outcomes, as the signal lists them."),
    headSha: z
      .string()
      .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i, 'Use the full commit SHA.')
      .transform(value => value.toLowerCase())
      .describe('The full SHA of the commit you reviewed: the head of the pushed branch.'),
    reason: clamped(MAX_REASON_LENGTH).describe('One or two sentences on the outcome.'),
    details: clamped(MAX_DETAILS_LENGTH)
      .optional()
      .describe('Markdown the next phase needs: the review report, its required changes and test results.'),
    changeRequest: z
      .object({
        title: z.string().trim().min(1).max(256),
        body: z.string().max(65_536).optional(),
        repository: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('The repository to open it in, when the session is filed under another one.'),
      })
      .strict()
      .optional()
      .describe('The change request to open from the reviewed commit before the outcome is reported.'),
  })
  .strict();

const suspendSchema = z.object({
  toolId: z.literal(SELF_REVIEW_TOOL),
  outcome: z.string(),
  headSha: z.string(),
  reason: z.string(),
});

const resumeSchema = z.object({
  action: z.enum(['approved', 'rejected']),
  feedback: z.string().optional(),
});

/**
 * The self-review phase's exit tool. It reports the outcome the review names, as
 * factory_report_outcome would. With a change request to open, it first asks for approval (on
 * its own when the board says so, else from a person) and opens it from the reviewed commit; a
 * declined approval fails the call, so nothing is reported and the agent calls again.
 */
export function createSelfReviewTool(options: {
  boundPhase: (execution: ToolExecution) => Promise<BoundPhase>;
  openChangeRequest?: OpenChangeRequest;
}) {
  return createTool({
    id: SELF_REVIEW_TOOL,
    description:
      "End this self-review with the outcome it reports, one of this phase's outcomes, and your findings in details. With changeRequest, it opens the change request from the reviewed commit once the call is approved, then reports the outcome. Only a phase that ends with factory_self_review takes it.",
    inputSchema,
    suspendSchema,
    resumeSchema,
    requireApproval: false,
    execute: async (input, context) => {
      const { board, stage, phase } = await options.boundPhase(context);
      if (phase.exitTool?.id !== SELF_REVIEW_TOOL) {
        throw new Error(`${phase.name} does not end with ${SELF_REVIEW_TOOL}; report its outcome as the signal says.`);
      }
      const outcomes = phaseOutcomes(board, stage);
      if (!outcomes.some(outcome => outcome.key === input.outcome)) {
        throw new Error(
          `${phase.name} has no outcome "${input.outcome}"; name one of: ${outcomes.map(outcome => outcome.key).join(', ')}.`,
        );
      }
      // A resumed call re-runs on the arguments as the model wrote them, so normalize here too.
      const headSha = input.headSha.toLowerCase();
      const result = exitOutcome({
        outcome: input.outcome,
        reason: input.reason,
        headSha,
        ...(input.details !== undefined ? { details: input.details } : {}),
      });
      if (!input.changeRequest) return result;
      const resume = resumeSchema.safeParse(context.agent?.resumeData);
      if (!resume.success) {
        if (!context.agent?.suspend) throw new Error(`${SELF_REVIEW_TOOL} needs an agent run to ask for approval.`);
        await context.agent.suspend({
          toolId: SELF_REVIEW_TOOL,
          outcome: input.outcome,
          headSha,
          reason: input.reason,
        });
        return undefined;
      }
      if (resume.data.action !== 'approved') {
        throw new Error(
          `Opening the change request was declined${resume.data.feedback?.trim() ? `: ${resume.data.feedback.trim()}` : '.'} Nothing was reported; address it and call ${SELF_REVIEW_TOOL} again.`,
        );
      }
      if (!options.openChangeRequest) throw new Error('This Factory runtime cannot open change requests.');
      const changeRequest = await options.openChangeRequest({ ...input.changeRequest, headSha }, context);
      return { ...result, changeRequest };
    },
  });
}

/** Marks the calls an approved factory_self_review makes to open its change request. */
const selfReviewOpening = new AsyncLocalStorage<true>();

/** Whether the current call runs inside an approved factory_self_review, the only path a phase ending with it opens by. */
export function openingForSelfReview(): boolean {
  return selfReviewOpening.getStore() === true;
}

/**
 * Opens a change request through the session's `source_control_create_change_request`, so
 * self-review's approval runs the same grant check, assignment and audit as the tool does.
 */
export function openChangeRequestWith(tool: NonNullable<IntegrationTools[string]>): OpenChangeRequest {
  return async (input, execution) => {
    if (typeof tool.execute !== 'function') throw new Error('This session cannot open change requests.');
    const created: unknown = await selfReviewOpening.run(true, () => tool.execute!(input, execution));
    const { id, url } = (created ?? {}) as { id?: unknown; url?: unknown };
    if ((typeof id !== 'string' && typeof id !== 'number') || typeof url !== 'string') {
      throw new Error('Opening the change request returned no change request.');
    }
    return { id, url };
  };
}
