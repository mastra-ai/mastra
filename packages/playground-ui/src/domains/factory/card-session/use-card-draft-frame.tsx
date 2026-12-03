import { SessionCardStageBar } from '../card-panel/session-card-stage-bar';
import { PanelSubject } from '../session/session-panel';
import { useSessionHost } from '../session/thread/chat/context/SessionHostContext';
import { CardDraftOverview } from './card-draft-overview';
import type { SessionFrameSlots } from './session-frame';
import { useDraftCard } from './use-draft-card';

/** The header and panel of a card's draft: the card's stage bar, and the card. Undefined off a draft. */
export function useCardDraftFrame(): SessionFrameSlots | undefined {
  const { factoryProjectId, workItemId, data } = useSessionHost();
  const { catalog, item, board } = useDraftCard(factoryProjectId, workItemId);
  const currentUserId = data.useViewer().data?.user?.userId;
  if (!workItemId || !factoryProjectId) return undefined;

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
