import { Button } from '@mastra/playground-ui/components/Button';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { EmptyStateArt } from '@mastra/playground-ui/components/EmptyStateArt';
import { useSessionHost } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';

import { ChatPageLayout } from './ChatPageLayout';

export function SessionNotFound({ factoryId }: { factoryId: string | undefined }) {
  const { navigate, links } = useSessionHost();
  return (
    <ChatPageLayout>
      <div className="grid min-h-0 place-items-center">
        <EmptyState
          as="h1"
          layout="split"
          iconSlot={<EmptyStateArt name="not-a-member" />}
          titleSlot="Session not found"
          descriptionSlot="This session does not exist, or it is private to another user."
          actionSlot={
            factoryId && (
              <Button variant="primary" onClick={() => navigate(links.newUserSession())}>
                Start a new session
              </Button>
            )
          }
        />
      </div>
    </ChatPageLayout>
  );
}
