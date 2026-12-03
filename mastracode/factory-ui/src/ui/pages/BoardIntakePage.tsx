import {
  useApplyReroute,
  useBoardCatalog,
  useIntakeDryRunQuery,
  useIntakeOrderQuery,
  useIntakeRoutesQuery,
  useNotRoutedQuery,
  useReroutePreview,
  useRouteAgain,
  useSaveIntakeOrder,
  useSkippedRulesQuery,
} from '@mastra/react/hooks/factory';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import {
  readCanvasFocus,
  RoutingNotRoutedCard,
  RoutingPage,
  useBoardSettingsHost,
} from '@mastra/playground-ui/domains/factory';
import type { CanvasFocus } from '@mastra/playground-ui/domains/factory';

import { BoardSettingsFocusPanel } from './board/BoardSettingsFocusPanel';
import { RouterBoardSettingsHost } from './board/RouterBoardSettingsHost';
import { useBoardConfigRoute } from '../domains/boardConfig/hooks/useBoardConfigRoute';
import { useActiveFactory } from '../domains/workspaces/components/FactoryLayout';

/** Which board takes new work: the order boards are offered a new issue or pull request, and the ones no board took. */
export function BoardIntakePage() {
  const factory = useActiveFactory();
  const boardId = useBoardConfigRoute()?.boardId ?? '';

  return (
    <PageLayout variant="page" body="fixed">
      <RouterBoardSettingsHost factoryId={factory.id} repositories={factory.repositories}>
        <BoardRouting factoryId={factory.id} boardId={boardId} />
      </RouterBoardSettingsHost>
    </PageLayout>
  );
}

/** The routing page once the intake order and the rules load; until then, or when the order can't, its frame. */
function BoardRouting({ factoryId, boardId }: { factoryId: string; boardId: string }) {
  const host = useBoardSettingsHost();
  const order = useIntakeOrderQuery(factoryId);
  const routes = useIntakeRoutesQuery(factoryId);
  const catalog = useBoardCatalog(factoryId);
  const dryRun = useIntakeDryRunQuery(factoryId).data;
  const skipped = useSkippedRulesQuery(factoryId).data;
  const reroute = useReroutePreview(factoryId).data;
  const notRouted = useNotRoutedQuery(factoryId);
  const saveOrder = useSaveIntakeOrder(factoryId);
  const applyReroute = useApplyReroute(factoryId);
  const routeAgain = useRouteAgain(factoryId);

  const focus = readCanvasFocus(host.searchParams);
  const go = (next?: CanvasFocus) => host.navigate(host.routingHref(boardId, { focus: next }));
  const boards = catalog.data ?? [];

  const notRoutedCard = notRouted.data ? (
    <RoutingNotRoutedCard
      pages={notRouted.data.pages}
      boards={boards}
      hasMore={notRouted.hasNextPage}
      onLoadMore={() => notRouted.fetchNextPage({ throwOnError: true })}
      onRouteAgain={routeAgain.mutateAsync}
      onWhy={decisionId => go({ test: decisionId })}
    />
  ) : notRouted.isError ? (
    <RoutingNotRoutedCard.Error />
  ) : (
    <RoutingNotRoutedCard.Skeleton />
  );
  const focusPanel = focus && (
    <BoardSettingsFocusPanel factoryId={factoryId} boardId={boardId} focus={focus} onFocus={go} onClose={() => go()} />
  );

  if (order.isError) return <RoutingPage.Error boardId={boardId} notRouted={notRoutedCard} focusPanel={focusPanel} />;
  if (!order.data || routes.isPending || catalog.isPending) {
    return <RoutingPage.Skeleton boardId={boardId} notRouted={notRoutedCard} focusPanel={focusPanel} />;
  }
  return (
    <RoutingPage
      // An unsaved order belongs to one project.
      key={factoryId}
      boardId={boardId}
      order={order.data}
      boards={boards}
      rules={routes.data}
      dryRun={dryRun}
      skipped={skipped}
      reroute={reroute}
      notRouted={notRoutedCard}
      focusPanel={focusPanel}
      onSaveOrder={saveOrder.mutateAsync}
      onApplyReroute={() => applyReroute.mutateAsync()}
    />
  );
}
