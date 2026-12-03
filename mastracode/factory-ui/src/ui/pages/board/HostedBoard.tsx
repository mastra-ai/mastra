import type { BoardCatalogResponse, InstalledBoardInfo, InstalledPhaseInfo, IntakeRouteInfo } from '@mastra/client-js';
import {
  BoardContent,
  BoardItemsSkeleton,
  BoardPhaseSetupCard,
  BoardStageCardsError,
  PhaseArrivalRules,
  phaseArrivals,
  useBoardRequest,
} from '@mastra/playground-ui/domains/factory';
import type { BoardContentActions, BoardLayout } from '@mastra/playground-ui/domains/factory';
import {
  useAttentionReasons,
  useBoardActivity,
  useBoardAgents,
  useBoardModelPacks,
  useBoardPhasesQuery,
  useCardSessions,
  useIntakeRoutesQuery,
  useItemDecisions,
  useRunQueue,
  useWorkItemFilterOptionsQuery,
} from '@mastra/react/hooks/factory';
import { useEffect, useMemo, useRef } from 'react';

import type { BoardIntakeState } from '../../domains/factory/hooks/useBoardIntakeSetup';
import type { FactoryProject } from '../../domains/workspaces/services/github';
import { AutoStartSwitch } from './AutoStartSwitch';
import { useBoardHost } from './useBoardHost';
import { useBoardWrites } from './useBoardWrites';

/**
 * Factory's board: reads what `BoardContent` shows through the Factory hooks, and picks the skeleton while
 * the board's view loads and the error when it failed. Mount it under the board's `BoardNavigationProvider`.
 */
export function HostedBoard({
  factory,
  definition,
  boards,
}: {
  factory: FactoryProject;
  definition: InstalledBoardInfo;
  /** The project's boards, from the catalog the page read to find this one. */
  boards: readonly InstalledBoardInfo[];
}) {
  const factoryProjectId = factory.id;
  const { host, intake } = useBoardHost(factory, definition);
  const request = useBoardRequest({ factoryProjectId, definition, viewer: host.viewer });
  const phases = useBoardPhasesQuery(factoryProjectId, request.phases);
  const sessions = useCardSessions(factoryProjectId);
  const decisions = useItemDecisions(factoryProjectId);
  const attentionReasons = useAttentionReasons(factoryProjectId, decisions.effectByItem);
  const runQueue = useRunQueue(factoryProjectId);
  const filterOptions = useWorkItemFilterOptionsQuery(factoryProjectId);
  // Keyed by the people the filters name: read before they answer, the activity would download twice.
  const activity = useBoardActivity(
    factoryProjectId,
    definition.id,
    filterOptions.isPending ? undefined : (filterOptions.data?.actorIds ?? []),
  );
  const intakeRoutes = useIntakeRoutesQuery(factoryProjectId);
  const agents = useBoardAgents(factoryProjectId).data;
  const modelPacks = useBoardModelPacks(factoryProjectId).data;
  const arrivals = useMemo(
    () => phaseArrivals(intakeRoutes.data?.intakeRoutes ?? [], definition),
    [intakeRoutes.data, definition],
  );

  const { writes, evaluatingStages } = useBoardWrites(factoryProjectId, host.viewer?.userId);
  const snapshotCurrent = !phases.isPlaceholderData;
  const nextAnswer = useNextAnswer(snapshotCurrent, phases.data);

  const { layout } = request.view;
  if (phases.isPending) return <BoardContent.Skeleton definition={definition} layout={layout} />;
  if (phases.isError) return <BoardContent.Error error={phases.error} onRetry={() => void phases.refetch()} />;

  const actions: BoardContentActions = {
    ...writes,
    loadMore: (stage, listed) => {
      // Every phase waits for a changed view's first answer; a phase already listed deeper asks for more.
      const viewAnswering = !snapshotCurrent && Object.keys(request.phases.windows).length === 0;
      if (viewAnswering) return nextAnswer();
      return request.deepen(stage, listed) ? nextAnswer() : Promise.resolve();
    },
  };

  return (
    <BoardContent
      factoryProjectId={factoryProjectId}
      definition={definition}
      request={request}
      host={host}
      data={{
        snapshot: phases.data,
        snapshotCurrent,
        boards,
        sessions,
        decisions,
        attentionReasons,
        runQueue: runQueue.data,
        filterOptions: filterOptions.data,
        activity: activity.data,
        agents,
        intakeRoutes: intakeRoutes.data?.intakeRoutes,
        // Only with every read that says who holds a card answered does the board refuse a move itself.
        ownersKnown: snapshotCurrent && decisions.isCurrent && runQueue.isSuccess && sessions.current,
        evaluatingStages,
      }}
      actions={actions}
      intakePlaceholder={intakePlaceholder(intake, definition, layout)}
      phaseSetup={phase => (
        <PhaseSetup
          factoryId={factoryProjectId}
          definition={definition}
          phase={phase}
          boards={boards}
          arriving={arrivals.get(phase.id) ?? []}
          rulesState={intakeRoutes.isPending ? 'pending' : intakeRoutes.isError ? 'error' : 'success'}
          agents={agents}
          modelPacks={modelPacks}
        />
      )}
    />
  );
}

/** What the board's first phase shows while its intake reads load, or once one failed. */
function intakePlaceholder(intake: BoardIntakeState, definition: InstalledBoardInfo, layout: BoardLayout) {
  if (intake.failure) return <BoardStageCardsError message={intake.failure.message} onRetry={intake.failure.retry} />;
  if (!intake.isPending) return undefined;
  const label = definition.phases.find(phase => phase.id === definition.initialPhase)?.title ?? definition.initialPhase;
  return <BoardItemsSkeleton label={`Loading ${label} column`} layout={layout} />;
}

function PhaseSetup({
  factoryId,
  definition,
  phase,
  boards,
  arriving,
  rulesState,
  agents,
  modelPacks,
}: {
  factoryId: string;
  definition: InstalledBoardInfo;
  phase: InstalledPhaseInfo;
  boards: readonly InstalledBoardInfo[];
  arriving: readonly IntakeRouteInfo[];
  rulesState: 'pending' | 'error' | 'success';
  agents: BoardCatalogResponse['agents'];
  modelPacks: Pick<BoardCatalogResponse, 'modelPacks' | 'defaultModelPackId'> | undefined;
}) {
  const label = phase.name ?? phase.title;
  return (
    <BoardPhaseSetupCard
      boardId={definition.id}
      phase={phase}
      phases={definition.phases}
      label={label}
      start={definition.initialPhase}
      rules={
        rulesState === 'pending' ? (
          <PhaseArrivalRules.Skeleton />
        ) : rulesState === 'error' ? (
          <PhaseArrivalRules.Error />
        ) : (
          <PhaseArrivalRules
            boardId={definition.id}
            phaseId={phase.id}
            label={label}
            arriving={arriving}
            boards={boards}
          />
        )
      }
      starts={<AutoStartSwitch factoryId={factoryId} boardId={definition.id} phase={phase} label={label} />}
      agents={agents}
      modelPacks={modelPacks}
    />
  );
}

/**
 * A promise for the board's next answer to the view it asks for: resolved once `answered` holds for
 * `data` other than the one on screen when it was asked, so a deeper phase settles once it shows.
 */
function useNextAnswer(answered: boolean, data: unknown) {
  const waiting = useRef<(() => void)[]>([]);
  useEffect(() => {
    if (!answered) return;
    const settled = waiting.current;
    waiting.current = [];
    for (const resolve of settled) resolve();
  }, [answered, data]);
  return () => new Promise<void>(resolve => waiting.current.push(resolve));
}
