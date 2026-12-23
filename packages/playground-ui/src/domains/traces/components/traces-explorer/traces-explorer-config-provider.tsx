import { useMemo } from 'react';
import type { ReactNode } from 'react';
import type { FeedbackOptions } from '../feedback-options';
import { TracesConfigContext } from './traces-explorer-context';
import type { TracesConfigContextValue } from './traces-explorer-context';
import type { TracesExplorerDiscovery } from './traces-explorer-data';
import { tracesListIdForScope } from './traces-explorer-support';
import type {
  TracesExplorerScope,
  TracesMetricsSupport,
  TracesRootSource,
  TracesSupport,
} from './traces-explorer-support';

type TracesConfigProviderProps = {
  support: TracesSupport;
  scope?: TracesExplorerScope;
  scopedFieldIds: ReadonlySet<string>;
  rootSource?: TracesRootSource;
  feedbackOptions?: FeedbackOptions;
  metricsSupport: TracesMetricsSupport;
  discovery: TracesExplorerDiscovery;
  children: ReactNode;
};

const HIDDEN_SCOPED_FIELD_IDS: readonly string[] = ['rootEntityType', 'entityId', 'entityName'];
const NO_HIDDEN_FIELD_IDS: readonly string[] = [];

/** What the explorer can do and how it is set up: what the parts read and never change. */
export function TracesConfigProvider({
  support,
  scope,
  scopedFieldIds,
  rootSource,
  feedbackOptions,
  metricsSupport,
  discovery,
  children,
}: TracesConfigProviderProps) {
  const listId = tracesListIdForScope(scope);
  const hiddenFieldIds = scope ? HIDDEN_SCOPED_FIELD_IDS : NO_HIDDEN_FIELD_IDS;
  // Keyed on their fields, so a host handing fresh option or discovery objects each render doesn't
  // re-render every part.
  const { fields: discoveryFields, canonicalFields } = discovery;
  const hasFeedbackOptions = feedbackOptions !== undefined;
  const { contextMode, feedbackUserId, allowDelete, allowReview } = feedbackOptions ?? {};
  const value = useMemo<TracesConfigContextValue>(
    () => ({
      ...support,
      listId,
      rootSource,
      scopedFieldIds,
      hiddenFieldIds,
      feedbackOptions: hasFeedbackOptions ? { contextMode, feedbackUserId, allowDelete, allowReview } : undefined,
      metricsSupport,
      discovery: { fields: discoveryFields, canonicalFields },
    }),
    [
      support,
      listId,
      rootSource,
      scopedFieldIds,
      hiddenFieldIds,
      hasFeedbackOptions,
      contextMode,
      feedbackUserId,
      allowDelete,
      allowReview,
      metricsSupport,
      discoveryFields,
      canonicalFields,
    ],
  );
  return <TracesConfigContext.Provider value={value}>{children}</TracesConfigContext.Provider>;
}
