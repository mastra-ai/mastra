import type { GetMemoryStatusResponse } from '@mastra/client-js';
import { AnalyzeObservationsButton } from '@mastra/playground-ui/domains/agents/chat/memory-sidebar/analyze-observations-button';
import { getObservationWindowTokens } from '@mastra/playground-ui/domains/agents/chat/memory-sidebar/lib/observation-window';
import { getObservationalMemoryActivity } from '@mastra/playground-ui/domains/agents/chat/memory-sidebar/lib/observational-memory-activity';
import { getObservationalMemorySettings } from '@mastra/playground-ui/domains/agents/chat/memory-sidebar/lib/observational-memory-settings';
import { MessagesProgressBar } from '@mastra/playground-ui/domains/agents/chat/memory-sidebar/messages-progress-bar';
import { ObservationalMemoryError } from '@mastra/playground-ui/domains/agents/chat/memory-sidebar/observational-memory-error';
import { ObservationalMemoryProgress } from '@mastra/playground-ui/domains/agents/chat/memory-sidebar/observational-memory-progress';
import { ObservationalMemorySection } from '@mastra/playground-ui/domains/agents/chat/memory-sidebar/observational-memory-section';
import { ObservationalMemorySkeleton } from '@mastra/playground-ui/domains/agents/chat/memory-sidebar/observational-memory-skeleton';
import { ObservationsProgressBar } from '@mastra/playground-ui/domains/agents/chat/memory-sidebar/observations-progress-bar';
import { useEntityRequestContext } from '@mastra/playground-ui/domains/request-context/hooks/use-entity-request-context';
import { useMemoryConfig, useObservationalMemoryWithHistory } from '@mastra/react/hooks/memory';
import { useMemoryTimeline, useObservationalMemoryContext } from '@/domains/agents/context';

export interface ObservationalMemoryOverviewProps {
  agentId: string;
  resourceId: string;
  threadId?: string;
  status: NonNullable<GetMemoryStatusResponse['observationalMemory']>;
}

/** How full the observation windows are, live while a run streams, with the way into the analysis. */
export function ObservationalMemoryOverview({
  agentId,
  resourceId,
  threadId,
  status,
}: ObservationalMemoryOverviewProps) {
  const [requestContext] = useEntityRequestContext('agent', agentId);
  const { isObservingFromStream, isReflectingFromStream, streamProgress } = useObservationalMemoryContext();
  const { isPanelOpen, openPanel, closePanel } = useMemoryTimeline();
  const { data: memoryConfig } = useMemoryConfig({
    agentId,
    requestContext,
    queryOptions: { enabled: Boolean(agentId) },
  });
  const activity = getObservationalMemoryActivity({
    status,
    stream: { isObserving: isObservingFromStream, isReflecting: isReflectingFromStream },
    now: Date.now(),
  });
  const { data, isPending, error, refetch } = useObservationalMemoryWithHistory({
    agentId,
    resourceId,
    threadId,
    isActive: activity.isObserving || activity.isReflecting,
  });

  if (isPending) return <ObservationalMemorySkeleton />;
  if (error && !data) return <ObservationalMemoryError onRetry={refetch} />;

  // Without a record yet, the windows start empty against the configured thresholds.
  const record = data?.record ?? undefined;
  const agentConfig = memoryConfig?.config?.observationalMemory;
  // The provider keeps the last progress it streamed, so only trust it for this thread.
  const liveProgress = streamProgress?.threadId === threadId ? streamProgress : undefined;
  const windowTokens = getObservationWindowTokens({ record, liveProgress, agentConfig });
  const settings = getObservationalMemorySettings({ record, agentConfig });

  return (
    <ObservationalMemorySection>
      <ObservationalMemoryProgress>
        <MessagesProgressBar
          tokens={windowTokens.messageTokens}
          threshold={windowTokens.messageThreshold}
          isObserving={activity.isObserving}
          settings={settings.observer}
          totalBudget={settings.totalBudget}
        />
        <ObservationsProgressBar
          tokens={windowTokens.observationTokens}
          threshold={windowTokens.observationThreshold}
          isReflecting={activity.isReflecting}
          settings={settings.reflector}
          totalBudget={settings.totalBudget}
        />
      </ObservationalMemoryProgress>
      <AnalyzeObservationsButton onClick={() => (isPanelOpen ? closePanel() : openPanel())} />
    </ObservationalMemorySection>
  );
}
