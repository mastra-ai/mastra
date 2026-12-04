import { ModelRoutingViewError } from './model-routing-view-error';
import { ModelRoutingViewRoot } from './model-routing-view-root';
import { ModelRoutingViewSkeleton } from './model-routing-view-skeleton';

/**
 * Which defaults chats and work-item runs use, with each defaults card's packs and providers. The host reads the
 * Factory and shows `ModelRoutingView.Skeleton` while it loads and `ModelRoutingView.Error` when it fails.
 */
export const ModelRoutingView = Object.assign(ModelRoutingViewRoot, {
  Skeleton: ModelRoutingViewSkeleton,
  Error: ModelRoutingViewError,
});
export type { ModelDefaultsSlots, ModelRoutingChange, ModelRoutingViewProps } from './model-routing-view-root';
export { ModelRoutingViewSkeleton } from './model-routing-view-skeleton';
export { ModelRoutingViewError } from './model-routing-view-error';
