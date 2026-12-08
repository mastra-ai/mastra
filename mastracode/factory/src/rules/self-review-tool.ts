import { AsyncLocalStorage } from 'node:async_hooks';

import { BOARD_IDENTIFIER_RE, MAX_BOARD_IDENTIFIER_LENGTH } from '@internal/factory-contract';
import type { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { BoardDefinition, BoardPhase } from '../boards/index.js';
import { exitResultOutcome, phaseOutcomes } from '../boards/phase-outcomes.js';
import type { IntegrationTools } from '../integrations/base.js';
import type { Card, FactoryRunBindingRecord } from '../storage/domains/work-items/base.js';
import { exitApproved, exitRefused } from './exit-result.js';

export const SELF_REVIEW_TOOL = 'factory_self_review';

const MAX_REASON_LENGTH = 1_000;
const MAX_DETAILS_LENGTH = 20_000;

/** What a Factory tool's execute gets: the call's request context and its agent run. */
export interface ToolExecution {
  requestContext: RequestContext;
  agent?: { toolCallId?: string };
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
    verdict: z
      .enum(['approve', 'needs-work'])
      .describe('approve opens the change request; needs-work sends the branch back without one.'),
    headSha: z
      .string()
      .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i, 'Use the full commit SHA.')
      .transform(value => value.toLowerCase())
      .describe('The full SHA of the commit you reviewed: the head of the pushed branch.'),
    reason: clamped(MAX_REASON_LENGTH).describe('One or two sentences on the verdict.'),
    details: clamped(MAX_DETAILS_LENGTH)
      .optional()
      .describe('Markdown the next phase needs: the review report, its required changes and test results.'),
    outcome: z
      .string()
      .max(MAX_BOARD_IDENTIFIER_LENGTH)
      .regex(BOARD_IDENTIFIER_RE)
      .optional()
      .describe(
        "With needs-work: one of this phase's outcomes to report in place of the one its refusal maps to, such as parking the card for a person.",
      ),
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
      .describe('With approve: the title and body of the change request to open.'),
  })
  .strict()
  .superRefine((input, ctx) => {
    if (input.verdict === 'approve' && !input.changeRequest) {
      ctx.addIssue({ code: 'custom', path: ['changeRequest'], message: 'approve needs the change request to open.' });
    }
    if (input.verdict === 'approve' && input.outcome !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['outcome'], message: 'Only needs-work names an outcome.' });
    }
  });

const suspendSchema = z.object({
  toolId: z.literal(SELF_REVIEW_TOOL),
  verdict: z.literal('approve'),
  headSha: z.string(),
  reason: z.string(),
});

const resumeSchema = z.object({
  action: z.enum(['approved', 'rejected']),
  feedback: z.string().optional(),
});

/**
 * The self-review phase's exit tool. Its verdict ends the phase: approve opens the change request
 * once the call is approved (on its own when the board says so, else by a person) and reports the
 * outcome the board maps approval to; needs-work, or a person declining, reports the refusal's.
 */
export function createSelfReviewTool(options: {
  boundPhase: (execution: ToolExecution) => Promise<BoundPhase>;
  openChangeRequest?: OpenChangeRequest;
}) {
  return createTool({
    id: SELF_REVIEW_TOOL,
    description:
      'End this self-review with your verdict on the pushed branch. approve opens the change request from it once the call is approved; needs-work sends the card back with your findings in details. Only a phase that ends with factory_self_review takes it.',
    inputSchema,
    suspendSchema,
    resumeSchema,
    requireApproval: false,
    execute: async (input, context) => {
      const { board, stage, phase } = await options.boundPhase(context);
      if (phase.exitTool?.id !== SELF_REVIEW_TOOL) {
        throw new Error(`${phase.name} does not end with ${SELF_REVIEW_TOOL}; report its outcome as the signal says.`);
      }
      // A resumed call re-runs on the arguments as the model wrote them, so normalize here too.
      const headSha = input.headSha.toLowerCase();
      const findings = {
        headSha,
        ...(input.details !== undefined ? { details: input.details } : {}),
      };
      if (input.verdict === 'needs-work') {
        const approvedKey = exitResultOutcome(board, stage, 'approved')?.key;
        if (input.outcome !== undefined && input.outcome === approvedKey) {
          throw new Error(`${phase.name} reports ${approvedKey} only when approve opens the change request.`);
        }
        if (
          input.outcome !== undefined &&
          !phaseOutcomes(board, stage).some(outcome => outcome.key === input.outcome)
        ) {
          const keys = phaseOutcomes(board, stage).map(outcome => outcome.key);
          throw new Error(`${phase.name} has no outcome "${input.outcome}"; name one of: ${keys.join(', ')}.`);
        }
        return exitRefused({
          reason: input.reason,
          ...findings,
          ...(input.outcome !== undefined ? { outcome: input.outcome } : {}),
        });
      }
      const resume = resumeSchema.safeParse(context.agent?.resumeData);
      if (!resume.success) {
        if (!context.agent?.suspend) throw new Error(`${SELF_REVIEW_TOOL} needs an agent run to ask for approval.`);
        await context.agent.suspend({
          toolId: SELF_REVIEW_TOOL,
          verdict: 'approve',
          headSha,
          reason: input.reason,
        });
        return undefined;
      }
      if (resume.data.action !== 'approved') {
        return exitRefused({
          reason: resume.data.feedback?.trim() || 'A person declined opening the change request.',
          ...findings,
        });
      }
      if (!options.openChangeRequest) {
        throw new Error('This Factory runtime cannot open change requests, so self-review cannot approve here.');
      }
      if (!input.changeRequest) throw new Error('approve needs the change request to open.');
      const changeRequest = await options.openChangeRequest({ ...input.changeRequest, headSha }, context);
      return { ...exitApproved({ reason: input.reason, ...findings }), changeRequest };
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
