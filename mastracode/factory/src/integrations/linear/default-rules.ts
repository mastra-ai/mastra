import type { FactoryLinearEventName, FactoryLinearRuleContext, FactoryRuleHandler } from '@internal/factory-contract';

export type LinearEventRules = Readonly<
  Record<FactoryLinearEventName, FactoryRuleHandler<FactoryLinearRuleContext> | null>
>;

export function linearCardTitle(issue: { identifier: string; title: string }): string {
  return `${issue.identifier}: ${issue.title}`;
}

function linearIssueObserved(context: FactoryLinearRuleContext) {
  if (context.item || !context.intake) return;
  return {
    type: 'upsertLinkedWorkItem',
    idempotencyKey: `${context.ingress.id}:issue-triage`,
    // Filed on the default board's first phase; the project's intake routes place it from there.
    board: context.intake.board,
    source: 'linear-issue',
    sourceKey: `linear:${context.issue.identifier}`,
    title: linearCardTitle(context.issue),
    url: context.issue.url,
    stage: context.intake.initialPhase,
    metadata: {
      linearIssueId: context.issue.id,
      ...(context.issue.projectId ? { linearProjectId: context.issue.projectId } : {}),
      identifier: context.issue.identifier,
      linearTitle: linearCardTitle(context.issue),
      sourceCreatedAt: context.issue.createdAt,
      linearState: context.issue.state,
      linearStateType: context.issue.stateType,
      linearPriority: context.issue.priorityLabel,
      linearAssignee: context.issue.assignee,
      linearCreator: context.issue.creator,
      linearTeam: context.issue.team,
      labels: [...context.issue.labels] as string[],
      ...(context.issue.assignee ? { assignee: context.issue.assignee } : {}),
      ...(context.issue.creator ? { creator: context.issue.creator, author: context.issue.creator } : {}),
    },
  } as const;
}

export const defaultLinearRules = Object.freeze({
  issueObserved: linearIssueObserved,
  issueClosed: null,
} satisfies LinearEventRules);
