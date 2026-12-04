import type { WorkItem } from '@mastra/client-js';
import type { ReactNode } from 'react';

import { CardDescriptionError, SourceDescriptionLoading, CardDescription as SharedCardDescription } from '../session';

/**
 * The card's description: the body the host read from the card's source, then the card's own.
 * The host draws `CardPanelDescription.Skeleton` while it reads the source, and passes
 * `<CardPanelDescription.Error />` as `note` when it couldn't.
 */
export function CardPanelDescription({
  item,
  source,
  note,
}: {
  item: WorkItem;
  /** The body read from the card's source; absent for sources with none to read. */
  source?: string | null;
  note?: ReactNode;
}) {
  return <SharedCardDescription source={source} own={item.description} note={note} />;
}

CardPanelDescription.Skeleton = SourceDescriptionLoading;

/** `CardPanelDescription` while the host reads the source. */
export const CardPanelDescriptionSkeleton = SourceDescriptionLoading;
CardPanelDescription.Error = CardDescriptionError;
