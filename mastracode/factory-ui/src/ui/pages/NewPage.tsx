import { NewSessionStart } from '@mastra/playground-ui/domains/factory';
import { SessionView } from '@mastra/playground-ui/domains/factory/session/thread/chat/components/SessionView';
import { useParams } from 'react-router';

import { useFactoryAuth } from '../../hooks/useFactoryAuth';
import { ChatPageLayout } from '../domains/chat/components/ChatPageLayout';
import { DraftModelGuard, DraftStartNotices } from '../domains/chat/components/DraftStart';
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
            <SessionView emptyState={<DraftSessionStart guards={guards} userDraft={false} />} />
          )}
        </ChatSessionBoundary>
      )}
    </ChatPageLayout>
  );
}

function UserDraft({ guards }: { guards: DraftModelGuards }) {
  const start = useStartUserSessionFromDraft();
  return <SessionView start={start} emptyState={<DraftSessionStart guards={guards} userDraft />} />;
}

/** What a new session's empty thread offers: a heading, then the board's starters and recent activity on a draft. */
function DraftSessionStart({ guards, userDraft }: { guards: DraftModelGuards; userDraft: boolean }) {
  const firstName = useFactoryAuth().data?.user?.name?.trim().split(/\s+/)[0];
  const { activeFactory, configurationError } = guards;
  const startsFromPrompt = userDraft && activeFactory;

  return (
    <NewSessionStart
      heading={firstName ? `What should we ship, ${firstName}?` : 'What should we ship?'}
      notices={<DraftStartNotices configurationError={configurationError} />}
      starters={startsFromPrompt && <StarterBoard factoryId={activeFactory.id} />}
      activity={startsFromPrompt && <FactoryActivity factoryId={activeFactory.id} />}
    />
  );
}
