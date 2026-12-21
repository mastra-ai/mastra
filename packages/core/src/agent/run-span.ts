import { EntityType, SpanType, getOrCreateSpan } from '../observability';
import type { GetOrCreateSpanOptions, Span, TracingPolicy } from '../observability';

/** What an agent run's span reads from the agent it runs. */
export interface AgentRunSpanSource {
  toRawConfig?: () => Record<string, unknown> | undefined;
}

export interface AgentRunSpanOptions extends Omit<
  GetOrCreateSpanOptions<SpanType.AGENT_RUN>,
  'type' | 'outcome' | 'name' | 'entityType' | 'entityId' | 'entityName' | 'tracingPolicy'
> {
  /** The agent the run executes. Its stored version goes on the span. */
  agent: AgentRunSpanSource;
  /** The id and name the span reports. A durable wrapper can expose its own. */
  entity: { id: string; name?: string };
  runId: string;
  /** Marks a span that continues a suspended run or replaces a crashed one. */
  kind?: 'resumed' | 'recovered';
  /** Also sets the deprecated `resolvedVersionId` attribute. */
  legacyVersionAttribute?: boolean;
  /** Required so each path keeps choosing where its policy comes from. */
  tracingPolicy: TracingPolicy | undefined;
}

/**
 * Opens the AGENT_RUN span of a plain or durable run, started, resumed, or recovered. Every path
 * shares the name, entity, and stored-version shape built here; callers add what
 * their path knows (input, attributes, metadata, and how the span joins an earlier trace).
 */
export function openAgentRunSpan({
  agent,
  entity,
  runId,
  kind,
  legacyVersionAttribute,
  attributes,
  metadata,
  tracingPolicy,
  ...options
}: AgentRunSpanOptions): Span<SpanType.AGENT_RUN> | undefined {
  const versionId = (typeof agent.toRawConfig === 'function' ? agent.toRawConfig()?.resolvedVersionId : undefined) as
    | string
    | undefined;
  return getOrCreateSpan({
    type: SpanType.AGENT_RUN,
    outcome: null,
    name: `agent run: '${entity.id}'${kind ? ` (${kind})` : ''}`,
    entityType: EntityType.AGENT,
    entityId: entity.id,
    entityName: entity.name,
    attributes: {
      ...attributes,
      // @deprecated — use entityVersionId (top-level span context field) instead.
      // Kept for backward compatibility during migration.
      ...(legacyVersionAttribute && versionId ? { resolvedVersionId: versionId } : {}),
    },
    metadata: { runId, ...metadata, ...(versionId ? { entityVersionId: versionId } : {}) },
    tracingPolicy,
    ...options,
  });
}
