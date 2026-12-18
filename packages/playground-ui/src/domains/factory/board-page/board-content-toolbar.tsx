import type { InstalledBoardInfo, IntakeRefreshResponse, ProviderPerson } from '@mastra/client-js';
import { ConfigureBoardButton, RefreshIntakeButton, RunQueueIndicator, boardLoop } from '../index';

import type { BoardChromeData, BoardHost } from './board-content-types';
import { boardParticipants } from './board-people';
import { FactoryBoardViewControls } from './board-view-controls';
import type { BoardRequest } from './use-board-request';

const NO_PEOPLE: readonly ProviderPerson[] = [];
const NO_LABELS: readonly string[] = [];

/** The board's filters, sort, layout and saved views, with the run queue, intake refresh and the board's settings beside them. */
export function BoardContentToolbar({
  definition,
  request,
  host,
  data,
  refreshIntake,
}: {
  definition: InstalledBoardInfo;
  request: BoardRequest;
  host: BoardHost;
  data: BoardChromeData;
  /** Absent while the board's first view loads. */
  refreshIntake?: () => Promise<IntakeRefreshResponse>;
}) {
  const participants = boardParticipants({
    people: data.filterOptions?.people ?? NO_PEOPLE,
    activityPage: data.activity,
    currentUser: host.viewer,
    personId: request.personId,
  });
  return (
    <FactoryBoardViewControls
      reviewsPullRequests={boardLoop(definition)?.pullRequestReview !== undefined}
      view={request.view}
      participants={participants}
      availableLabels={data.filterOptions?.labels ?? NO_LABELS}
      currentUserId={host.viewer?.userId}
      filterSources={host.filterSources}
      aside={
        <div className="flex items-center gap-2">
          {data.runQueue && <RunQueueIndicator boards={data.boards} queue={data.runQueue} />}
          <RefreshIntakeButton refresh={refreshIntake} />
          <ConfigureBoardButton boardId={definition.id} />
        </div>
      }
    />
  );
}
