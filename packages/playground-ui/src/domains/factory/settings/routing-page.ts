import { RoutingPageError, RoutingPageRoot, RoutingPageSkeleton } from './routing-page-root';

export type { RoutingPageProps } from './routing-page-root';

export const RoutingPage = Object.assign(RoutingPageRoot, {
  Skeleton: RoutingPageSkeleton,
  Error: RoutingPageError,
});
