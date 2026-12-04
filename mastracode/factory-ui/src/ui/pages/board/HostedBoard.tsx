import type { InstalledBoardInfo, InstalledPhaseInfo } from '@mastra/client-js';
import {
  BoardContent,
  BoardContentSkeleton,
  BoardItemsSkeleton,
  BoardPhaseSetupPanel,
  BoardPhaseSetupPanelSkeleton,
  BoardStageCardsError,
  useBoardRequest,
} from '@mastra/playground-ui/domains/factory';
import type { BoardLayout } from '@mastra/playground-ui/domains/factory';
import { useBoardContent, usePhaseSetup } from '@mastra/react/hooks/factory';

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
  const setup = usePhaseSetup(factoryProjectId, definition.id);

  const phaseSetup = (phase: InstalledPhaseInfo) => {
    const values = setup.forPhase(phase);
    if (setup.intakeRoutes.isPending)
      return <BoardPhaseSetupPanelSkeleton definition={definition} phase={phase} values={values} />;
    if (setup.intakeRoutes.isError)
      return <BoardPhaseSetupPanel.Error definition={definition} phase={phase} values={values} />;
    return (
      <BoardPhaseSetupPanel
        definition={definition}
        phase={phase}
        values={values}
        intakeRoutes={setup.intakeRoutes.data.intakeRoutes}
      />
    );
  };

  if (phases.isError) return <BoardContent.Error error={phases.error} onRetry={() => void phases.refetch()} />;
  if (!data) {
    return (
      <BoardContentSkeleton
        factoryProjectId={factoryProjectId}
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
