import { changeRequestsHeading, changeRequestsNoun } from '../card/change-request-state';
import { sessionChangeRequests } from '../card/session-change-requests';
import { SectionLoadError } from '../session/card-overview';
import { overviewSectionClass } from '../session/session-layout';
import { CardPanelOverview, CardPanelOverviewSkeleton } from './card-overview';
import type { CardWorkspaceSlot } from './card-panel-host';
import { ChangeRequestList } from './change-request-list';
import { useOpenSessionCard } from './session-card-context';
import { useSessionSubscriptions } from './use-session-panel';

/** The session panel's overview: the card the thread works on, else the pull requests it follows. */
export function SessionPanelOverview({ workspace }: { workspace: CardWorkspaceSlot | undefined }) {
  const { session, links } = useSessionSubscriptions();
  const { repository, provider } = session;
  const card = useOpenSessionCard();
  const pullRequestsFailed = session.failed || links.failed;

  // All at once: a section arriving late would push down the ones under it.
  if (card.loading || session.loading || links.pending || (card.item && card.boardsLoading)) {
    return <CardPanelOverviewSkeleton workspace={workspace !== undefined} />;
  }

  if (card.failed || !card.item) {
    const requests = sessionChangeRequests({ subscriptions: links.subscriptions, provider });
    const providers = repository ? [provider] : [];
    return (
      <>
        {card.failed ? (
          <section aria-label="Card" className={overviewSectionClass}>
            <SectionLoadError>Couldn't load the card.</SectionLoadError>
          </section>
        ) : null}
        {workspace?.({ repository: repository && { slug: repository.slug, provider } })}
        {pullRequestsFailed || requests.length > 0 ? (
          <section aria-label={changeRequestsHeading(providers)} className={overviewSectionClass}>
            {pullRequestsFailed ? (
              <SectionLoadError>{`Couldn't load ${changeRequestsNoun(providers)}.`}</SectionLoadError>
            ) : (
              <ChangeRequestList requests={requests} repository={repository?.slug} complete />
            )}
          </section>
        ) : null}
      </>
    );
  }

  return (
    <CardPanelOverview
      item={card.item}
      sessionItems={card.sessionItems}
      boards={card.boards}
      boardsFailed={card.boardsFailed}
      repository={repository}
      repositoryFailed={session.failed}
      subscriptions={links.subscriptions}
      pullRequestsFailed={pullRequestsFailed}
      workspace={workspace}
    />
  );
}
