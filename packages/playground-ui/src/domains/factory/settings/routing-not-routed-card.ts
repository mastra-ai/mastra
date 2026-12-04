import {
  RoutingNotRoutedCardError,
  RoutingNotRoutedCardRoot,
  RoutingNotRoutedCardSkeleton,
} from './routing-not-routed-card-root';

export type { RoutingNotRoutedCardProps } from './routing-not-routed-card-root';

export const RoutingNotRoutedCard = Object.assign(RoutingNotRoutedCardRoot, {
  Skeleton: RoutingNotRoutedCardSkeleton,
  Error: RoutingNotRoutedCardError,
});
