import type { DraftCard } from '@mastra/react/hooks/factory';

import type { CardRepositoryState } from '../card-panel/card-panel-host';
import { SessionCardStageBar } from '../card-panel/session-card-stage-bar';
import { PanelSubject } from '../session/session-panel';
import { useSessionHost } from '../session/thread/chat/context/SessionHostContext';
import { CardDraftOverview } from './card-draft-overview';
import type { SessionFrameSlots } from './session-frame';

const NO_CARD_REPOSITORY: CardRepositoryState = { repository: undefined, loading: false, failed: false };

export interface CardDraftFrameValues {
  /** The repository the draft's session would start in. Leave it out where sessions have no repository. */
  repository?: CardRepositoryState;
  /** The signed-in user, whose own moves the stage bar tells apart. */
  viewerId?: string;
}

/** The header and panel of `draft`'s page: the card's stage bar, and the card. Undefined off a draft. */
export function useCardDraftFrame(
  draft: DraftCard | undefined,
  { repository = NO_CARD_REPOSITORY, viewerId }: CardDraftFrameValues = {},
): SessionFrameSlots | undefined {
  const { factoryProjectId, workItemId } = useSessionHost();
  if (!draft || !workItemId || !factoryProjectId) return undefined;
  const { catalog, item, board } = draft;

  return {
    panel: item
      ? {
          subject: lead => <PanelSubject lead={lead} title={item.title} />,
          overview: () => (
            <CardDraftOverview
              item={item}
              boards={catalog.data}
              boardsFailed={catalog.isLoadingError}
              repository={repository}
            />
          ),
        }
      : undefined,
    headerCenter:
      item && board ? (
        <SessionCardStageBar
          item={item}
          sessionItems={[item]}
          board={board}
          factoryProjectId={factoryProjectId}
          currentUserId={viewerId}
        />
      ) : undefined,
  };
}
