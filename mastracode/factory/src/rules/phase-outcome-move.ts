import type { AgentControllerEvent } from '@mastra/core/agent-controller';

import type { FactoryBoardEngine, FactoryRunEndedBinding } from '../board-engine/engine.js';
import { boardForWorkItem } from '../boards/index.js';
import type { BoardRegistry } from '../boards/index.js';
import { outcomeStays, pendingPhaseOutcome, reportedPhaseOutcome } from '../boards/phase-outcomes.js';
import { toBoardSource } from '../boards/project-boards.js';
import type { ProjectBoardSource } from '../boards/project-boards.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { FactoryRuleRejectedError } from './dispatch-errors.js';

export interface PhaseOutcomeMoveDeps {
  storage: Pick<WorkItemsStorage, 'get'>;
  boards: BoardRegistry | ProjectBoardSource;
  boardEngine: Pick<FactoryBoardEngine, 'requestMove'>;
}

/**
 * Moves the card by the outcome its session reported on the phase it still sits in: sessions say
 * how a phase ended, and only the board engine moves the card. Called once the session's run
 * ended. False when the card holds no outcome for its current phase. A refusal throws a
 * {@link FactoryRuleRejectedError}, settled unless the card kept changing under the request.
 *
 * With `expected`, return false unless the active phase still holds a pending outcome
 * reported by this binding. Hosted review verdicts are not applied by this helper.
 *
 * Every caller asks under the same ingress for one report, so a run end seen twice (by the
 * dispatcher watching the run and by the session itself) asks once and gets one verdict.
 */
export async function applyPhaseOutcome(
  deps: PhaseOutcomeMoveDeps,
  binding: FactoryRunEndedBinding,
  expected?: { phase: string },
): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    const item = await deps.storage.get({ orgId: binding.orgId, id: binding.workItemId });
    if (!item) return false;
    const reported = expected && reportedPhaseOutcome(item, expected.phase);
    if (
      expected &&
      (item.factoryProjectId !== binding.factoryProjectId ||
        item.stages.length !== 1 ||
        item.stages[0] !== expected.phase ||
        reported?.bindingId !== binding.id ||
        reported.source !== 'reported')
    )
      return false;
    const board = boardForWorkItem(item);
    const definition = (await toBoardSource(deps.boards).load(binding)).get(board);
    const pending = definition ? pendingPhaseOutcome(definition, item) : undefined;
    if (
      !pending ||
      outcomeStays(definition!, item, pending) ||
      (expected && (pending.exitTool || pending.at !== reported?.at))
    )
      return false;
    const result = await deps.boardEngine.requestMove({
      orgId: binding.orgId,
      factoryProjectId: binding.factoryProjectId,
      workItemId: item.id,
      board,
      stage: pending.to,
      expectedRevision: item.revision,
      activeBindingId: expected ? binding.id : undefined,
      actor: { type: 'agent', bindingId: binding.id, role: binding.role },
      ingress: { type: 'agent', identity: `${binding.id}:outcome:${item.stages[0]}:${pending.at}` },
      cause: `${pending.label}: ${pending.reason}`,
    });
    if (result.status === 'accepted') return true;
    // The card changed under the request; read it again, and apply what it holds now.
    if (result.code === 'stale' && attempt < 3) continue;
    throw new FactoryRuleRejectedError(
      result.code,
      `The board engine refused outcome ${pending.outcome} (${pending.label}): ${result.reason}`,
      result.code !== 'stale',
    );
  }
}

const endedRuns = new WeakMap<object, { session: string; count: number }>();

/**
 * Names the latest run the session ended in this process, once {@link observeSessionPhaseOutcome}
 * watches it. Only for a run the open-run ledger doesn't hold: the name means nothing to another
 * process, where the ledger's kickoff id names the run for every worker.
 */
export function latestRunEnd(session: object): string | undefined {
  const ended = endedRuns.get(session);
  return ended ? `${ended.session}:${ended.count}` : undefined;
}

type RunEndSession = {
  subscribe(listener: (event: AgentControllerEvent) => void): () => void;
};

/**
 * Tells the board engine whenever a run of a bound session ends, however the run started: a plan
 * approved hours after the dispatcher stopped watching its run still ends its phase when the
 * resumed run ends.
 */
export function observeSessionPhaseOutcome(
  session: RunEndSession,
  options: {
    binding: () => Promise<FactoryRunEndedBinding | null>;
    boardEngine: () => Pick<FactoryBoardEngine, 'requestMove' | 'runEnded'> | undefined;
    /**
     * The kickoff id the open-run ledger holds for the run that is ending, which the dispatcher
     * of any worker names the same run end by. Asked as the run ends, before its row is closed.
     */
    openRun?: () => Promise<string | undefined>;
  },
): () => void {
  return session.subscribe(event => {
    if (event.type !== 'agent_end') return;
    const ended = endedRuns.get(session) ?? { session: crypto.randomUUID(), count: 0 };
    endedRuns.set(session, { ...ended, count: ended.count + 1 });
    if (event.reason !== 'complete') return;
    const local = latestRunEnd(session);
    const shared = options.openRun?.().catch(() => undefined);
    void (async () => {
      const runEnd = (await shared) ?? local;
      const boardEngine = options.boardEngine();
      if (!boardEngine) return;
      const binding = await options.binding();
      if (binding) await boardEngine.runEnded({ ...binding, runEnd }, boardEngine);
    })().catch(error => {
      console.warn('[Factory] Unable to apply the outcome a session reported.', error);
    });
  });
}
