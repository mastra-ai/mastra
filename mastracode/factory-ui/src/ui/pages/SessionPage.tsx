import { useDraftedCardId } from '@mastra/playground-ui/domains/factory/card-session';

import { EmptyThreadState } from '../domains/chat/components/EmptyThreadState';
import { SessionView } from '@mastra/playground-ui/domains/factory/session/thread/chat/components/SessionView';
import { RouteThreadSync } from '../../hooks/useRouteThreadSync';
import { CardDraftPage } from './CardDraftPage';

export function SessionPage() {
  const draftedCardId = useDraftedCardId();
  if (draftedCardId) return <CardDraftPage workItemId={draftedCardId} />;
  return (
    <>
      <RouteThreadSync />
      <SessionView emptyState={<EmptyThreadState />} />
    </>
  );
}
