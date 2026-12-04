import type { ReactNode } from 'react';

import { PanelSubject, PanelSubjectSkeleton } from '../session/session-panel';
import { useOpenSessionCard } from './session-card-context';
import { IconUser } from '@/ds/icons/central/IconUser';

export interface SessionPanelSubjectFallback {
  title: string | undefined;
  /** Draws the person icon for a thread a user opened, not one a card started. */
  userThread?: boolean;
}

function userThreadIcon(userThread: boolean | undefined) {
  return userThread ? <IconUser aria-hidden className="size-icon-md text-muted-foreground" /> : undefined;
}

/**
 * The session panel's heading: the card's title (from `SessionCardContext`), else the session's.
 * The host draws `SessionPanelSubject.Skeleton` while it reads the card, or the session's title.
 */
export function SessionPanelSubject({
  lead,
  fallback,
}: {
  lead: ReactNode | undefined;
  fallback?: SessionPanelSubjectFallback;
}) {
  const card = useOpenSessionCard();
  if (card.item) return <PanelSubject lead={lead} title={card.item.title} />;
  return <PanelSubject lead={lead} icon={userThreadIcon(fallback?.userThread)} title={fallback?.title} />;
}

/** The session panel's heading while the host reads the card, or the title of a thread without one. */
function SessionPanelSubjectSkeleton({ lead, userThread }: { lead: ReactNode | undefined; userThread?: boolean }) {
  return <PanelSubjectSkeleton lead={lead} icon={userThreadIcon(userThread)} />;
}

SessionPanelSubject.Skeleton = SessionPanelSubjectSkeleton;
