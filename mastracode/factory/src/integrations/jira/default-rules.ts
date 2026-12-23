import type { FactoryJiraEventName, FactoryJiraRuleContext, FactoryRuleHandler } from '@internal/factory-contract';

export type JiraEventRules = Readonly<Record<FactoryJiraEventName, FactoryRuleHandler<FactoryJiraRuleContext> | null>>;

function jiraIssueObserved(context: FactoryJiraRuleContext) {
  if (context.item || !context.intake) return;
  return {
    type: 'upsertLinkedWorkItem',
    idempotencyKey: `${context.ingress.id}:issue-triage`,
    // Filed on the default board's first phase; the project's intake routes place it from there.
    board: context.intake.board,
    source: 'jira-issue',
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
      project: context.issue.project,
      site: context.issue.site,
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

export const defaultJiraRules = Object.freeze({
  issueObserved: jiraIssueObserved,
  issueClosed: null,
} satisfies JiraEventRules);
