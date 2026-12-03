import type { DraftCard } from '@mastra/react/hooks/factory';

import { SessionCardStageBar } from '../card-panel/session-card-stage-bar';
import { PanelSubject } from '../session/session-panel';
import { useSessionHost } from '../session/thread/chat/context/SessionHostContext';
import { CardDraftOverview } from './card-draft-overview';
import type { SessionFrameSlots } from './session-frame';

/** The header and panel of `draft`'s page: the card's stage bar, and the card. Undefined off a draft. */
export function useCardDraftFrame(draft: DraftCard | undefined): SessionFrameSlots | undefined {
  const { factoryProjectId, workItemId, data } = useSessionHost();
  const currentUserId = data.useViewer().data?.user?.userId;
  if (!draft || !workItemId || !factoryProjectId) return undefined;
  const { catalog, item, board } = draft;

  return {
    panel: item
      ? {
          subject: lead => <PanelSubject lead={lead} title={item.title} />,
          overview: () => <CardDraftOverview item={item} boards={catalog.data} boardsFailed={catalog.isLoadingError} />,
        }
      : undefined,
    headerCenter:
      item && board ? (
        <SessionCardStageBar
          item={item}
          sessionItems={[item]}
          board={board}
          factoryProjectId={factoryProjectId}
          currentUserId={currentUserId}
        />
      ) : undefined,
  };
}
