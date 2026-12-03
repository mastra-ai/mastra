import { useBoardRoutingScreen } from '@mastra/react/hooks/factory';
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
  const screen = useBoardRoutingScreen(factoryId);
  const focus = readCanvasFocus(host.searchParams);
  const go = (next?: CanvasFocus) => host.navigate(host.routingHref(boardId, { focus: next }));

  const notRouted =
    screen.notRouted.status === 'success' ? (
      <RoutingNotRoutedCard {...screen.notRouted.data} onWhy={decisionId => go({ test: decisionId })} />
    ) : screen.notRouted.status === 'error' ? (
      <RoutingNotRoutedCard.Error />
    ) : (
      <RoutingNotRoutedCard.Skeleton />
    );
  const focusPanel = focus && (
    <BoardSettingsFocusPanel factoryId={factoryId} boardId={boardId} focus={focus} onFocus={go} onClose={() => go()} />
  );

  if (screen.status === 'error')
    return <RoutingPage.Error boardId={boardId} notRouted={notRouted} focusPanel={focusPanel} />;
  if (screen.status === 'pending') {
    // The side panel waits for the page, so a rule's unsaved edit never remounts as the page loads in under it.
    return <RoutingPage.Skeleton boardId={boardId} notRouted={notRouted} />;
  }
  return (
    <RoutingPage
      // An unsaved order belongs to one project.
      key={factoryId}
      boardId={boardId}
      {...screen.data}
      {...screen.actions}
      notRouted={notRouted}
      focusPanel={focusPanel}
    />
  );
}
