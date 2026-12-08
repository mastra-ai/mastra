import { BOARD_IDENTIFIER_RE, MAX_BOARD_IDENTIFIER_LENGTH, workItemSource } from '@internal/factory-contract';
import type { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';

import { z } from 'zod';
import {
  boardFlow,
  boardForWorkItem,
  hasPullRequest,
  reviewedChangeRequest,
  REVIEW_CONTEXT,
  workItemPhaseSemantics,
} from '../boards/index.js';
import type { BoardRegistry } from '../boards/index.js';
import {
  countOutcome,
  OUTCOME_COUNTS_METADATA_KEY,
  outcomeStays,
  OUTCOME_RECORDS_METADATA_KEY,
  sendsBack,
  storedOutcomeRecords,
  PHASE_OUTCOME_METADATA_KEY,
  phaseOutcomes,
  reportedPhaseOutcome,
  storedOutcomeCounts,
} from '../boards/phase-outcomes.js';
import type { OutcomeRecord, ReportedPhaseOutcome } from '../boards/phase-outcomes.js';
import { toBoardSource } from '../boards/project-boards.js';
import type { ProjectBoardSource } from '../boards/project-boards.js';
import { legacyOutcomeCounts } from '../boards/work-migrations.js';
import type { IntegrationTools } from '../integrations/base.js';
import { WorkItemUpdateConflictError } from '../storage/domains/work-items/base.js';
import type { Card, FactoryRunBindingRecord, WorkItemsStorage } from '../storage/domains/work-items/base.js';
import type { FactorySessionSourceLookup } from './binding-context.js';
import { resolveFactorySessionAddress, setFactoryToolsRole } from './binding-context.js';

const MAX_REASON_LENGTH = 1_000;
const MAX_DETAILS_LENGTH = 20_000;

// Providers strip maxLength from the JSON schema and models can't count characters, so a hard
// cap invites overshoot-retry loops at the end of every run. Accept and clamp instead.
const clampedReason = z
  .string()
  .trim()
  .min(1)
  .transform(value => (value.length <= MAX_REASON_LENGTH ? value : `${value.slice(0, MAX_REASON_LENGTH - 1)}…`));

const commitShaSchema = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i, 'Use the full commit SHA.')
  .transform(value => value.toLowerCase());

const reportOutcomeInputSchema = z
  .object({
    outcome: z
      .string()
      .max(MAX_BOARD_IDENTIFIER_LENGTH)
      .regex(BOARD_IDENTIFIER_RE)
      .describe('One of the outcome keys the factory-phase signal lists for the current phase.'),
    reason: clampedReason.describe('One or two sentences on why the phase ended this way.'),
    details: z
      .string()
      .trim()
      .min(1)
      .transform(value => (value.length <= MAX_DETAILS_LENGTH ? value : `${value.slice(0, MAX_DETAILS_LENGTH - 1)}…`))
      .optional()
      .describe(
        'Markdown the session working the next phase needs to act on this outcome, such as review findings and a test report.',
      ),
    headSha: commitShaSchema
      .optional()
      .describe(
        "The full SHA of the commit your work is at. A review of a change request must report the head it reviewed. Without it, any other phase is recorded at the change request's last known head, if the card has one.",
      ),
  })
  .strict();

export async function createFactoryOutcomeTools(options: {
  requestContext: RequestContext;
  storage: WorkItemsStorage;
  sessions?: FactorySessionSourceLookup;
  boards?: BoardRegistry | ProjectBoardSource;
  /** Hosted runs are scoped to a binding and phase; the host records and applies review verdicts. */
  resolveBoundRun?: (context: RequestContext) => Promise<{
    binding: FactoryRunBindingRecord;
    phase: string;
  } | null>;
}): Promise<IntegrationTools> {
  const boundRun = await options.resolveBoundRun?.(options.requestContext);
  if (options.resolveBoundRun && !boundRun) return {};
  const resolution = boundRun
    ? { address: boundRun.binding, binding: boundRun.binding }
    : await resolveFactorySessionAddress({
        requestContext: options.requestContext,
        storage: options.storage,
        sessions: options.sessions,
      });
  if (!resolution) return {};
  const availableBinding = resolution.binding ?? (await options.storage.findActiveRunBinding(resolution.address));
  if (!availableBinding) {
    // No live binding for this session. A resumed session whose binding was
    // revoked when its work item reached a terminal stage was retired out from
    // under the model: rather than silently drop the tool — which leaves the
    // resumed run to rationalize a false blocked state — surface a tool that
    // fails with the concrete reason. Threads that were never bound (or whose
    // binding was rotated to a peer role, leaving the item still in flight) get
    // no tool as before.
    const retired = await options.storage.findRunBindingBySession(resolution.address);
    if (retired && retired.status === 'revoked' && options.boards) {
      const item = await options.storage.get({ orgId: retired.orgId, id: retired.workItemId });
      if (
        item &&
        workItemPhaseSemantics(await toBoardSource(options.boards).load(retired), item)?.kind === 'terminal'
      ) {
        return { factory_report_outcome: createRetiredSessionTool(retired.workItemId, item.stages[0]) };
      }
    }
    return {};
  }
  setFactoryToolsRole(options.requestContext, availableBinding.role);
  return {
    factory_report_outcome: createTool({
      id: 'factory_report_outcome',
      description:
        "Report how the current phase of the Factory card bound to this thread ended, as one of the outcome keys the factory-phase signal lists. Factory moves the card to that outcome's phase once this run ends; you never move the card yourself. Report again to change it before the run ends.",
      inputSchema: reportOutcomeInputSchema,
      requireApproval: false,
      execute: async ({ outcome, reason, details, headSha }, execution) => {
        const currentBoundRun = await options.resolveBoundRun?.(execution.requestContext);
        const currentResolution = options.resolveBoundRun
          ? currentBoundRun && { address: currentBoundRun.binding }
          : await resolveFactorySessionAddress({
              requestContext: execution.requestContext,
              storage: options.storage,
              sessions: options.sessions,
            });
        const currentAddress = currentResolution?.address ?? null;
        if (!currentAddress || !execution.agent?.toolCallId) {
          throw new Error('Factory outcomes require an authenticated bound agent tool call.');
        }
        for (let attempt = 1; ; attempt++) {
          const binding = await options.storage.findActiveRunBinding(currentAddress);
          // For OSS sessions, authority is the work item this session is bound to, not the binding
          // row: handing the next role its turn rotates the binding while this turn's tools stay
          // live. Re-pointing a session at a different item is the hijack this guards against.
          // Hosted runs are fixed to the binding and phase they were built for and checked below
          // against both the build-time and the current resolution.
          if (!binding || binding.workItemId !== availableBinding.workItemId) {
            throw new Error('Factory agent binding is unavailable, revoked, or no longer matches this session.');
          }
          const boards = await toBoardSource(options.boards).load(binding);
          const item = await options.storage.get({ orgId: binding.orgId, id: binding.workItemId });
          if (!item) throw new Error('Bound Factory work item not found.');
          const stage = item.stages.length === 1 ? item.stages[0]! : undefined;
          if (
            currentBoundRun &&
            (binding.id !== boundRun?.binding.id ||
              binding.id !== currentBoundRun.binding.id ||
              stage !== currentBoundRun.phase ||
              stage !== boundRun?.phase)
          ) {
            throw new Error('Factory outcome no longer matches the bound run and phase.');
          }
          const board = boards.get(boardForWorkItem(item));
          const phase = stage === undefined ? undefined : board?.phases[stage];
          if (!board || stage === undefined || phase?.kind !== 'working' || phase.runner.context !== binding.role) {
            throw new Error(
              `This session does not work the card in its current phase (${item.stages.join(', ')}), so it has no outcome to report.`,
            );
          }
          const allowed = phaseOutcomes(board, stage);
          const declared = allowed.find(candidate => candidate.key === outcome);
          if (!declared) {
            throw new Error(
              `${phase.name} has no outcome "${outcome}"; report one of: ${allowed.map(candidate => candidate.key).join(', ')}.`,
            );
          }
          // The commit the session worked at, as it names it: a push during a review must not
          // pass for reviewed, so a review of a change request has to name the head it checked.
          // Any other phase on a card with a change request falls back to its last synced head.
          const source = workItemSource(item.externalSource);
          const changeRequest = hasPullRequest({ source, workItem: item.workItem })
            ? reviewedChangeRequest({ ...item, source })
            : undefined;
          if (changeRequest && headSha === undefined && phase.runner.context === REVIEW_CONTEXT) {
            throw new Error(
              `Report headSha, the full SHA of the change request head you reviewed, with ${phase.name}'s outcome.`,
            );
          }
          const pullRequestHead = item.metadata?.pullRequestHeadSha;
          const head =
            headSha ??
            (changeRequest && typeof pullRequestHead === 'string' ? pullRequestHead.toLowerCase() : undefined);
          const stamp: ReportedPhaseOutcome = {
            phase: stage,
            outcome: declared.key,
            to: declared.to,
            reason,
            source: 'reported',
            at: new Date().toISOString(),
            bindingId: binding.id,
            ...(head !== undefined ? { headSha: head } : {}),
            ...(changeRequest?.number !== undefined ? { changeRequestNumber: changeRequest.number } : {}),
          };
          // Reporting again in the same visit replaces the earlier report, so it counts once.
          const replaced = reportedPhaseOutcome(item, stage)?.outcome;
          const counts = countOutcome(
            storedOutcomeCounts(item.metadata) ?? legacyOutcomeCounts(item.metadata, boardFlow(board).selfReview) ?? {},
            stage,
            declared.key,
            replaced,
          );
          const record: OutcomeRecord = {
            outcome: declared.key,
            label: declared.label,
            to: declared.to,
            reason,
            at: stamp.at,
            context: phase.runner.context,
            sentBack: sendsBack(board, stage, declared),
            ...(details !== undefined ? { details } : {}),
            ...(head !== undefined ? { headSha: head } : {}),
            ...(changeRequest?.number !== undefined ? { changeRequestNumber: changeRequest.number } : {}),
          };
          try {
            await options.storage.update({
              orgId: binding.orgId,
              id: item.id,
              userId: `agent:${binding.id}`,
              expectedRevision: item.revision,
              activeBindingId: binding.id,
              patch: {
                metadata: {
                  [PHASE_OUTCOME_METADATA_KEY]: stamp,
                  [OUTCOME_COUNTS_METADATA_KEY]: counts,
                  [OUTCOME_RECORDS_METADATA_KEY]: { ...storedOutcomeRecords(item.metadata), [stage]: record },
                },
              },
            });
          } catch (error) {
            if (error instanceof WorkItemUpdateConflictError && attempt < 3) continue;
            throw error;
          }
          // A review of a change request is copied onto the card that authored it, so that card's
          // sessions read what the review said, and at which commit.
          const parent =
            record.context === REVIEW_CONTEXT && record.changeRequestNumber !== undefined && item.parentWorkItemId
              ? await options.storage.get({ orgId: binding.orgId, id: item.parentWorkItemId })
              : null;
          if (parent) {
            await options.storage.update({
              orgId: binding.orgId,
              id: parent.id,
              userId: `agent:${binding.id}`,
              patch: {
                metadata: {
                  [OUTCOME_RECORDS_METADATA_KEY]: { ...storedOutcomeRecords(parent.metadata), [stage]: record },
                },
              },
            });
          }
          return {
            status: 'reported',
            outcome: declared.key,
            label: declared.label,
            to: board.phases[declared.to]?.name ?? declared.to,
            note: outcomeStays(board, item, declared)
              ? 'The card stays in this phase. Finish your reply, then stop.'
              : 'Factory moves the card once this run ends. Finish your reply, then stop.',
          };
        }
      },
    }),
  };
}

/**
 * A retired session's outcome tool: it exists only to fail loudly. The run's
 * binding was revoked when its work item settled at a terminal stage, so there
 * is no phase left to report on. Registering it (instead of dropping the tool)
 * stops a resumed model from inventing a false "blocked" state when the
 * affordance it expects has silently vanished.
 */
function createRetiredSessionTool(workItemId: string, stage: string | undefined): IntegrationTools[string] {
  return createTool({
    id: 'factory_report_outcome',
    description:
      'This Factory session has been retired: its work item already reached a terminal stage and the run binding was revoked. No outcome can be reported from this session.',
    inputSchema: reportOutcomeInputSchema,
    requireApproval: false,
    execute: async () => {
      throw new Error(
        `This Factory session has been retired: work item ${workItemId} reached a terminal stage${
          stage ? ` (${stage})` : ''
        } and its run binding was revoked. No outcome can be reported from this session.`,
      );
    },
  });
}
