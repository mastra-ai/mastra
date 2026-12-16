import { buttonVariants } from '@mastra/playground-ui/components/Button';
import { Notice } from '@mastra/playground-ui/components/Notice';
import { CardDraftView, useDraftedCardView } from '@mastra/playground-ui/domains/factory/card-session';
import { IconArrowRotateClockwise } from '@mastra/playground-ui/icons/central/IconArrowRotateClockwise';
import { useCardControls, useDraftCard, useWorkItemSessionRepositoryQuery } from '@mastra/react/hooks/factory';
import { Link, useParams } from 'react-router';
import { SessionExpiredState } from '../domains/auth/components/SessionExpiredState';
import { ConfigurationErrorNotice, DraftModelGuard } from '../domains/chat/components/DraftStart';
import { EmptyThreadState } from '../domains/chat/components/EmptyThreadState';
import { RouteThreadSync } from '../../hooks/useRouteThreadSync';
import { useFactoryAuth } from '../../hooks/useFactoryAuth';
import { useDraftModelGuards } from '../domains/chat/hooks/useDraftModelGuards';
import { useStartCardSessionFromDraft } from '../domains/factory/hooks/useStartCardSessionFromDraft';
import { settingsSectionPath } from '../domains/settings/settingsSections';
import { factoryHomePath } from '../domains/workspaces/services/factoryPaths';

export function CardDraftPage({ workItemId }: { workItemId: string }) {
  const { factoryId = '', workItemId: routedWorkItemId } = useParams<{ factoryId: string; workItemId?: string }>();
  const guards = useDraftModelGuards(factoryId, 'factory');
  const draft = useDraftCard(factoryId, workItemId);
  const { item, board } = draft;
  const factory = guards.activeFactory;
  const unconfigured = guards.missingModel || guards.missingCredential !== undefined;
  const drafting = Boolean(routedWorkItemId && item && factory && !unconfigured);
  const sessionRepository = useWorkItemSessionRepositoryQuery(factoryId, drafting ? item : undefined);
  const draftStart = useStartCardSessionFromDraft(
    factory,
    item,
    sessionRepository.error || sessionRepository.isPlaceholderData ? undefined : sessionRepository.data,
  );
  const viewerId = useFactoryAuth().data?.user?.userId;
  const controls = useCardControls(board ? factoryId : undefined, viewerId, { runQueue: true });
  const view = useDraftedCardView(draft);

  if (view.kind === 'error')
    return <CardDraftView.Error error={view.error} onRetry={view.retry} sessionExpired={<SessionExpiredState />} />;
  if (view.kind === 'not-found') {
    return (
      <CardDraftView.NotFound
        backSlot={
          <Link to={factoryHomePath({ id: factoryId })} className={buttonVariants({ variant: 'primary' })}>
            Back to the board
          </Link>
        }
      />
    );
  }
  // Only the draft waits for the factory; the thread it started already has it.
  if (view.kind === 'loading' || (routedWorkItemId && !factory)) return <CardDraftView.Skeleton />;

  return (
    <CardDraftView
      item={view.item}
      board={board}
      start={draftStart}
      controls={controls}
      emptyThreadState={<EmptyThreadState />}
      unconfigured={() => (unconfigured ? <DraftModelGuard guards={guards} /> : undefined)}
      notices={
        <>
          {guards.configurationError && <ConfigurationErrorNotice error={guards.configurationError} />}
          <CardRepositoryNotice factoryId={factoryId} lookup={sessionRepository} />
        </>
      }
    >
      <RouteThreadSync />
    </CardDraftView>
  );
}

function CardRepositoryNotice({
  factoryId,
  lookup,
}: {
  factoryId: string;
  lookup: ReturnType<typeof useWorkItemSessionRepositoryQuery>;
}) {
  if (lookup.error) {
    return (
      <Notice
        variant="warning"
        action={
          <Notice.Button
            icon={<IconArrowRotateClockwise />}
            onClick={() => void lookup.refetch()}
            loading={lookup.isFetching}
          >
            Retry
          </Notice.Button>
        }
      >
        {`Could not find this card's repository: ${lookup.error.message}`}
      </Notice>
    );
  }
  if (lookup.data?.status !== 'unlinked') return null;
  return (
    <Notice
      variant="warning"
      action={
        <Notice.Button render={<Link to={settingsSectionPath(factoryId, 'repositories')} />}>
          Open repository settings
        </Notice.Button>
      }
    >
      {lookup.data.hint}
    </Notice>
  );
}
