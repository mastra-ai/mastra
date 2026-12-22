import type {
  FactoryRuleHandler,
  FactorySecurityAdvisoryEventName,
  FactorySecurityAdvisoryRuleContext,
} from '@internal/factory-contract';

export type SecurityAdvisoryEventRules = Readonly<
  Record<FactorySecurityAdvisoryEventName, FactoryRuleHandler<FactorySecurityAdvisoryRuleContext> | null>
>;

const CLOSED_STATES = new Set(['published', 'closed']);

export function isClosedAdvisoryState(state: string): boolean {
  return CLOSED_STATES.has(state);
}

function securityAdvisoryObserved(context: FactorySecurityAdvisoryRuleContext) {
  if (context.item || !context.intake) return;
  const { advisory } = context;
  return {
    type: 'upsertLinkedWorkItem',
    idempotencyKey: `${context.ingress.id}:advisory-intake`,
    // Filed on the default board's first phase; the project's intake routes place it from there.
    board: context.intake.board,
    source: 'github-security-advisory',
    sourceKey: advisory.id,
    title: advisory.title,
    ...(advisory.description ? { description: advisory.description } : {}),
    url: advisory.url,
    stage: context.intake.initialPhase,
    metadata: {
      identifier: advisory.ghsaId,
      repository: advisory.repository,
      state: advisory.state,
      severity: advisory.severity,
      packageNames: [...advisory.packageNames] as string[],
      ghsaId: advisory.ghsaId,
      cveId: advisory.cveId,
      author: advisory.author,
      // Anyone can report an advisory, so its card never counts as trusted.
      authorTrusted: false,
      labels: [...advisory.labels] as string[],
      sourceCreatedAt: advisory.createdAt,
      createdAt: advisory.createdAt,
      updatedAt: advisory.updatedAt,
    },
  } as const;
}

export const defaultSecurityAdvisoryRules = Object.freeze({
  advisoryObserved: securityAdvisoryObserved,
  advisoryClosed: null,
} satisfies SecurityAdvisoryEventRules);
