import type { InstalledBoardInfo, WorkItem } from '@mastra/client-js';
import type { ReactNode } from 'react';

import type { CardControls } from '../card-panel/card-controls';
import { CardPanelStageBar } from '../card-panel/card-panel-stage-bar';
import { PanelSubject } from '../session/session-panel';
import { useSessionHost } from '../session/thread/chat/context/SessionHostContext';
import type { SessionFrameSlots } from './session-frame';

/** The card a draft page starts a session for, as the host read it. */
export interface CardDraftFrameCard {
  /** The card, once the host has it; until then the frame draws no panel or stage bar. */
  item: WorkItem | undefined;
  /** The board the card sits on. */
  board: InstalledBoardInfo | undefined;
}

export interface CardDraftFrameValues {
  /** The draft panel's body: `CardDraftOverview`, or `CardDraftOverview.Skeleton` while the host reads. */
  overview?: ReactNode;
  /** The cards under it: `CardPhasesPanel`. */
  panels?: ReactNode;
  /** Who holds the card, and the moves the host sends: `useCardControls` from `@mastra/react`. Without it the header shows no stage bar. */
  controls?: CardControls;
}

/** The header and panel of `draft`'s page: the card's stage bar, and the card. Undefined without a draft. */
export function useCardDraftFrame(
  draft: CardDraftFrameCard | undefined,
  { overview, panels, controls }: CardDraftFrameValues = {},
): SessionFrameSlots | undefined {
  const { factoryProjectId } = useSessionHost();
  if (!draft || !factoryProjectId) return undefined;
  const { item, board } = draft;

  return {
    panel: item
      ? {
          subject: lead => <PanelSubject lead={lead} title={item.title} />,
          overview: () => overview,
          panels: () => panels,
        }
      : undefined,
    headerCenter:
      item && board && controls ? (
        <CardPanelStageBar item={item} sessionItems={[item]} board={board} controls={controls} />
      ) : undefined,
  };
}
