import type {
  InstalledBoardInfo,
  IntakeDecisionInfo,
  IntakeNotRoutedResponse,
  IntakeRouteAgainResponse,
} from '@mastra/client-js';
import { useState } from 'react';

import {
  NOT_ROUTED_ANCHOR,
  NotRoutedCard as SharedNotRoutedCard,
  NotRoutedItem,
  SettingsIntegrationIcon,
  isIntakeProvider,
  useBoardSettingsHost,
} from '../index';
import type { IntakeProvider } from '../index';
import { toast } from '@/ds/components/Toaster';
import { usePendingAction } from '@/hooks/use-pending-action';

export interface RoutingNotRoutedCardProps {
  /** The Not routed items read so far, a page at a time. */
  pages: readonly IntakeNotRoutedResponse[];
  /** The project's boards, from the catalog, to name where an item was filed. */
  boards: readonly InstalledBoardInfo[];
  /** More items are left to read. */
  hasMore: boolean;
  /** Reads the next page. */
  onLoadMore: () => Promise<unknown>;
  /** Files the item again after its rules or labels changed; answers with where it went. */
  onRouteAgain: (decisionId: string) => Promise<IntakeRouteAgainResponse>;
  /** Opens the item's test: why no board took it. */
  onWhy: (decisionId: string) => void;
}

/**
 * The end of the intake order: where a new issue or pull request lands when no board's rules take it, with the recent
 * ones listed under it. Route again files one after its rules or labels change.
 */
function RoutingNotRoutedCardRoot({
  pages,
  boards,
  hasMore,
  onLoadMore,
  onRouteAgain,
  onWhy,
}: RoutingNotRoutedCardProps) {
  const { hash } = useBoardSettingsHost();
  const [routing, setRouting] = useState<string>();
  const loadMore = usePendingAction(onLoadMore);
  const boardNames = new Map(boards.map(board => [board.id, board.name]));
  const items = pages.flatMap(page => page.notRouted);
  const canEdit = pages[0]?.canEdit ?? false;

  const routeAgain = async (item: IntakeDecisionInfo) => {
    setRouting(item.id);
    try {
      const placed = await onRouteAgain(item.id);
      toast.success(`Filing “${item.title}” on ${boardNames.get(placed.boardKey) ?? placed.boardKey}.`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'The item wasn’t filed.');
    } finally {
      setRouting(current => (current === item.id ? undefined : current));
    }
  };

  return (
    <SharedNotRoutedCard
      id={NOT_ROUTED_ANCHOR}
      defaultOpen={hash === `#${NOT_ROUTED_ANCHOR}`}
      count={items.length}
      pending={false}
      error={loadMore.failed}
      hasMore={hasMore}
      loadingMore={loadMore.isRunning}
      onLoadMore={() => void loadMore.run()}
    >
      {items.map(item => {
        const { provider, source } = sourceParts(item.sourceKey);
        return (
          <NotRoutedItem
            key={item.id}
            item={item}
            icon={provider && <SettingsIntegrationIcon provider={provider} className="size-icon-xs" />}
            source={source}
            routing={routing === item.id}
            onWhy={() => onWhy(item.id)}
            onRouteAgain={canEdit ? () => void routeAgain(item) : undefined}
          />
        );
      })}
    </SharedNotRoutedCard>
  );
}

/** The Not routed card while its first page loads, or when it didn't (`failed`). */
function NotRoutedPlaceholder({ failed }: { failed: boolean }) {
  const { hash } = useBoardSettingsHost();
  return (
    <SharedNotRoutedCard
      id={NOT_ROUTED_ANCHOR}
      defaultOpen={hash === `#${NOT_ROUTED_ANCHOR}`}
      count={0}
      pending={!failed}
      error={failed}
      hasMore={false}
      loadingMore={false}
      onLoadMore={() => undefined}
    >
      {null}
    </SharedNotRoutedCard>
  );
}

/** The Not routed card while its first page loads. */
function RoutingNotRoutedCardSkeleton() {
  return <NotRoutedPlaceholder failed={false} />;
}

/** The Not routed card when its items didn't load. */
function RoutingNotRoutedCardError() {
  return <NotRoutedPlaceholder failed />;
}

export const RoutingNotRoutedCard = Object.assign(RoutingNotRoutedCardRoot, {
  Skeleton: RoutingNotRoutedCardSkeleton,
  Error: RoutingNotRoutedCardError,
});

/** Splits `github:acme/app#1` into the provider, for its mark, and the rest, to show. */
function sourceParts(sourceKey: string | null | undefined): { provider?: IntakeProvider; source?: string } {
  if (!sourceKey) return {};
  const colon = sourceKey.indexOf(':');
  const prefix = sourceKey.slice(0, colon);
  if (colon < 0 || !isIntakeProvider(prefix)) return { source: sourceKey };
  return { provider: prefix, source: sourceKey.slice(colon + 1) };
}
