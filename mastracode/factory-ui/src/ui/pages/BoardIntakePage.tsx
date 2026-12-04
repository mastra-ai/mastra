import { useBoardRoutingScreen, useIntakeDryRunQuery } from '@mastra/react/hooks/factory';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import {
  parseRoutingPageShape,
  readCanvasFocus,
  RoutingNotRoutedCard,
  RoutingPage,
  routingPageShape,
  useBoardSettingsHost,
} from '@mastra/playground-ui/domains/factory';
import { useLastKnown } from '@mastra/playground-ui/hooks/use-last-known';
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
  // The 30-day counts load on their own; the sources hold their places until they answer.
  const dryRunPending = useIntakeDryRunQuery(factoryId).isPending;
  const focus = readCanvasFocus(host.searchParams);
  const go = (next?: CanvasFocus) => host.navigate(host.routingHref(boardId, { focus: next }));
  // The order column's shape last time (its notices, cards and rows), so the skeleton takes the place the page will.
  const shape = parseRoutingPageShape(
    parseStored(
      useLastKnown(
        `factory:${factoryId}:routing:${boardId}:shape`,
        screen.status === 'success' ? JSON.stringify(routingPageShape(screen.data, boardId)) : undefined,
        isString,
      ),
    ),
  );

  // What no board took shows with the order above it, not under a card still loading.
  const notRouted =
    screen.status === 'pending' ? (
      <RoutingNotRoutedCard.Skeleton />
    ) : screen.notRouted.status === 'success' ? (
      <RoutingNotRoutedCard {...screen.notRouted.data} onWhy={decisionId => go({ test: decisionId })} />
    ) : screen.notRouted.status === 'error' ? (
      <RoutingNotRoutedCard.Error />
    ) : (
      <RoutingNotRoutedCard.Skeleton />
    );
  const focusPanel = focus && (
    <BoardSettingsFocusPanel factoryId={factoryId} boardId={boardId} focus={focus} onFocus={go} onClose={() => go()} />
  );

  // The side panel waits for the page, so a rule's unsaved edit never remounts as the order loads or recovers.
  if (screen.status === 'error') return <RoutingPage.Error boardId={boardId} notRouted={notRouted} />;
  if (screen.status === 'pending') {
    return <RoutingPage.Skeleton boardId={boardId} notRouted={notRouted} shape={shape} />;
  }
  return (
    <RoutingPage
      // An unsaved order belongs to one project.
      key={factoryId}
      boardId={boardId}
      {...screen.data}
      dryRunPending={dryRunPending}
      {...screen.actions}
      notRouted={notRouted}
      focusPanel={focusPanel}
    />
  );
}

const isString = (stored: unknown): stored is string => typeof stored === 'string';

function parseStored(stored: string | undefined): unknown {
  if (stored === undefined) return undefined;
  try {
    return JSON.parse(stored);
  } catch {
    return undefined;
  }
}
