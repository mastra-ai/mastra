import { SessionPanelSubject as SharedSessionPanelSubject } from '@mastra/playground-ui/domains/factory';
import type { ReactNode } from 'react';

import { useOpenSession } from '../hooks/useOpenSession';

export function SessionPanelSubject({ lead }: { lead: ReactNode | undefined }) {
  const session = useOpenSession();
  return (
    <SharedSessionPanelSubject
      lead={lead}
      fallback={{ title: session.title, loading: session.loading, userThread: session.isUserThread }}
    />
  );
}
