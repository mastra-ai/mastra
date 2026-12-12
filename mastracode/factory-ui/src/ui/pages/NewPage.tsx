import { SessionView } from '@mastra/playground-ui/domains/factory/session/thread/chat/components/SessionView';
import { useParams } from 'react-router';

import { useFactoryAuth } from '../../hooks/useFactoryAuth';
import { ChatPageLayout } from '../domains/chat/components/ChatPageLayout';
import { DraftModelGuard, DraftStart } from '../domains/chat/components/DraftStart';
import { StarterBoard } from '../domains/chat/components/starters/StarterBoard';
import { ChatSessionBoundary } from '../domains/chat/context/ChatSessionProvider';
import { useDraftModelGuards } from '../domains/chat/hooks/useDraftModelGuards';
import type { DraftModelGuards } from '../domains/chat/hooks/useDraftModelGuards';
import { useStartUserSessionFromDraft } from '../domains/chat/hooks/useStartUserSessionFromDraft';
import { FactoryActivity } from '../domains/factory/components/activity/FactoryActivity';

export function NewPage() {
  const { factoryId, draftSessionId } = useParams<{ factoryId: string; draftSessionId: string }>();
  const guards = useDraftModelGuards(factoryId, 'user');

  return (
    <ChatPageLayout title="New session">
      {guards.missingModel || guards.missingCredential ? (
        <DraftModelGuard guards={guards} />
      ) : (
        // Remount only the chat content per draft, never the app shell.
        <ChatSessionBoundary key={draftSessionId}>
          {draftSessionId ? (
            <UserDraft guards={guards} />
          ) : (
            <SessionView emptyState={<NewSessionStart guards={guards} userDraft={false} />} />
          )}
        </ChatSessionBoundary>
      )}
    </ChatPageLayout>
  );
}

/** The person's own new session, which its first prompt starts under the draft's id. */
function UserDraft({ guards }: { guards: DraftModelGuards }) {
  const start = useStartUserSessionFromDraft();
  return <SessionView start={start} emptyState={<NewSessionStart guards={guards} userDraft />} />;
}

function NewSessionStart({ guards, userDraft }: { guards: DraftModelGuards; userDraft: boolean }) {
  const firstName = useFactoryAuth().data?.user?.name?.trim().split(/\s+/)[0];
  const { activeFactory, configurationError } = guards;
  const startsFromPrompt = userDraft && activeFactory;

  return (
    <DraftStart
      heading={firstName ? `What should we ship, ${firstName}?` : 'What should we ship?'}
      configurationError={configurationError}
      starters={startsFromPrompt && <StarterBoard factoryId={activeFactory.id} />}
    >
      {startsFromPrompt && <FactoryActivity factoryId={activeFactory.id} />}
    </DraftStart>
  );
}
