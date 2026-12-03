import type { BoardCatalogResponse, InstalledBoardInfo, InstalledPhaseInfo, IntakeRouteInfo } from '@mastra/client-js';
import {
  BoardContent,
  BoardItemsSkeleton,
  BoardPhaseSetupCard,
  BoardStageCardsError,
  PhaseArrivalRules,
  StartsToggle,
  onItsOwn,
  phaseArrivals,
  startsText,
  useBoardRequest,
} from '@mastra/playground-ui/domains/factory';
import type { BoardLayout } from '@mastra/playground-ui/domains/factory';
import {
  useBoardContent,
  useBoardModelPacks,
  useIntakeRoutesQuery,
  usePhaseAutoStart,
} from '@mastra/react/hooks/factory';
import { useMemo } from 'react';

import type { BoardIntakeState } from '../../domains/factory/hooks/useBoardIntakeSetup';
import type { FactoryProject } from '../../domains/workspaces/services/github';
import { useBoardHost } from './useBoardHost';

/**
 * Factory's board: reads what `BoardContent` shows through `useBoardContent`, and picks the skeleton while
 * the board's view loads and the error when it failed. Mount it under the board's `BoardNavigationProvider`.
 */
export function HostedBoard({ factory, definition }: { factory: FactoryProject; definition: InstalledBoardInfo }) {
  const factoryProjectId = factory.id;
  const { host, intake } = useBoardHost(factory, definition);
  const request = useBoardRequest({ factoryProjectId, definition, viewer: host.viewer });
  const { phases, chrome, data, actions } = useBoardContent(
    factoryProjectId,
    definition.id,
    request,
    host.viewer?.userId,
  );
  const intakeRoutes = useIntakeRoutesQuery(factoryProjectId);
  const modelPacks = useBoardModelPacks(factoryProjectId).data;
  const arrivals = useMemo(
    () => phaseArrivals(intakeRoutes.data?.intakeRoutes ?? [], definition),
    [intakeRoutes.data, definition],
  );

  const phaseSetup = (phase: InstalledPhaseInfo) => (
    <PhaseSetup
      factoryId={factoryProjectId}
      definition={definition}
      phase={phase}
      boards={chrome.boards}
      arriving={arrivals.get(phase.id) ?? []}
      rulesState={intakeRoutes.isPending ? 'pending' : intakeRoutes.isError ? 'error' : 'success'}
      agents={chrome.agents}
      modelPacks={modelPacks}
    />
  );

  if (phases.isError) return <BoardContent.Error error={phases.error} onRetry={() => void phases.refetch()} />;
  if (!data) {
    return (
      <BoardContent.Skeleton
        definition={definition}
        request={request}
        host={host}
        data={chrome}
        phaseSetup={phaseSetup}
      />
    );
  }
  return (
    <BoardContent
      factoryProjectId={factoryProjectId}
      definition={definition}
      request={request}
      host={host}
      data={data}
      actions={actions}
      intakePlaceholder={intakePlaceholder(intake, definition, request.view.layout)}
      phaseSetup={phaseSetup}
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
  agents: BoardCatalogResponse['agents'] | undefined;
  modelPacks: Pick<BoardCatalogResponse, 'modelPacks' | 'defaultModelPackId'> | undefined;
}) {
  const label = phase.name ?? phase.title;
  const { autoStart, autoStartWhen, setAutoStart } = usePhaseAutoStart(factoryId, definition.id, phase);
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
      starts={
        <StartsToggle
          label={label}
          autoStart={autoStart}
          starts={startsText({ autoStart, autoStartWhen })}
          toggle={autoStart ? onItsOwn('Start automatically', autoStartWhen) : 'Start automatically'}
          onChange={setAutoStart}
        />
      }
      agents={agents}
      modelPacks={modelPacks}
    />
  );
}
