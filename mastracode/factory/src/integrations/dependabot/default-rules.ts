import type { FactoryDependabotEventName, FactoryDependabotRuleContext, FactoryRuleHandler } from '@internal/factory-contract';

export type DependabotEventRules = Readonly<
  Record<FactoryDependabotEventName, FactoryRuleHandler<FactoryDependabotRuleContext> | null>
>;

const CLOSED_STATES = new Set(['dismissed', 'fixed', 'auto_dismissed']);

export function isClosedDependabotState(state: string): boolean {
  return CLOSED_STATES.has(state);
}

function dependabotAlertObserved(context: FactoryDependabotRuleContext) {
  if (context.item || !context.intake) return;
  const { alert } = context;
  return {
    type: 'upsertLinkedWorkItem',
    idempotencyKey: `${context.ingress.id}:alert-intake`,
    // Filed on the default board's first phase; the project's intake routes place it from there.
    board: context.intake.board,
    source: 'github-dependabot-alert',
    sourceKey: alert.id,
    title: alert.title,
    ...(alert.description ? { description: alert.description } : {}),
    url: alert.url,
    stage: context.intake.initialPhase,
    metadata: {
      identifier: `${alert.repository}#dependabot-${alert.number}`,
      repository: alert.repository,
      number: alert.number,
      state: alert.state,
      severity: alert.severity,
      packageName: alert.packageName,
      ecosystem: alert.ecosystem,
      manifestPath: alert.manifestPath,
      ghsaId: alert.ghsaId,
      cveId: alert.cveId,
      author: 'dependabot',
      labels: [...alert.labels] as string[],
      sourceCreatedAt: alert.createdAt,
      createdAt: alert.createdAt,
      updatedAt: alert.updatedAt,
    },
  } as const;
}

export const defaultDependabotRules = Object.freeze({
  alertObserved: dependabotAlertObserved,
  alertClosed: null,
} satisfies DependabotEventRules);
