import type { FactoryIncidentioEventName, FactoryIncidentioRuleContext, FactoryRuleHandler } from '@internal/factory-contract';

export type IncidentioEventRules = Readonly<
  Record<FactoryIncidentioEventName, FactoryRuleHandler<FactoryIncidentioRuleContext> | null>
>;

function incidentioFollowUpObserved(context: FactoryIncidentioRuleContext) {
  if (context.item || !context.intake) return;
  return {
    type: 'upsertLinkedWorkItem',
    idempotencyKey: `${context.ingress.id}:follow-up-triage`,
    // Filed on the default board's first phase; the project's intake routes place it from there.
    board: context.intake.board,
    source: 'incidentio-follow-up',
    sourceKey: context.issue.id,
    title: context.issue.title,
    url: context.issue.url,
    stage: context.intake.initialPhase,
    metadata: {
      identifier: context.issue.identifier,
      issueRef: context.issue.id,
      sourceCreatedAt: context.issue.createdAt,
      state: context.issue.state,
      stateType: context.issue.stateType,
      priority: context.issue.priorityLabel,
      incident: context.issue.incident,
      assignee: context.issue.assignee,
      assignees: (context.issue.assignee ? [context.issue.assignee] : []) as string[],
      creator: context.issue.author,
      author: context.issue.author,
      labels: [...context.issue.labels] as string[],
      createdAt: context.issue.createdAt,
      updatedAt: context.issue.updatedAt,
    },
  } as const;
}

export const defaultIncidentioRules = Object.freeze({
  followUpObserved: incidentioFollowUpObserved,
  followUpClosed: null,
} satisfies IncidentioEventRules);
