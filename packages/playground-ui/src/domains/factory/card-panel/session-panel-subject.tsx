import type { ReactNode } from 'react';

import { PanelSubject } from '../session/session-panel';
import { useOpenSessionCard } from './session-card-context';
import { IconUser } from '@/ds/icons/central/IconUser';

export interface SessionPanelSubjectFallback {
  title: string | undefined;
  loading: boolean;
  /** Draws the person icon for a thread a user opened, not one a card started. */
  userThread?: boolean;
}

/** The session panel's heading: the card's title, else the session's. */
export function SessionPanelSubject({
  lead,
  fallback,
}: {
  lead: ReactNode | undefined;
  fallback?: SessionPanelSubjectFallback;
}) {
  const card = useOpenSessionCard();

  if (card.loading) return <PanelSubject lead={lead} loading />;
  if (card.item) return <PanelSubject lead={lead} title={card.item.title} />;
  return (
    <PanelSubject
      lead={lead}
      icon={fallback?.userThread ? <IconUser aria-hidden className="size-icon-md text-muted-foreground" /> : undefined}
      title={fallback?.title}
      loading={fallback?.loading ?? false}
    />
  );
}
