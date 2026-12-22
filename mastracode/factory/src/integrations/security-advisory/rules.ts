import { closeReason } from '@internal/factory-contract';
import type {
  BoardEventFacts,
  FactorySecurityAdvisoryRuleContext,
  FactoryRuleDecision,
} from '@internal/factory-contract';
import { boardForWorkItem, rulePhaseField, withIntakeTarget } from '../../boards/index.js';
import type { BoardRegistry } from '../../boards/index.js';
import { toBoardSource } from '../../boards/project-boards.js';
import type { ProjectBoardSource } from '../../boards/project-boards.js';
import { routeEventDecision } from '../../rules/event-rules.js';
import { assertFactoryDecisionTarget, validateFactoryRuleDecisions } from '../../rules/validation.js';
import type { StoredBoardScope } from '../../storage/domains/boards/base.js';
import type { FactoryProjectsStorage } from '../../storage/domains/projects/base.js';
import type { Card, WorkItemsStorage } from '../../storage/domains/work-items/base.js';
import type { IntegrationContext } from '../base.js';
import { defaultSecurityAdvisoryRules, isClosedAdvisoryState } from './default-rules.js';
import type { SecurityAdvisoryEventRules } from './default-rules.js';

const MAX_STALE_RULE_ATTEMPTS = 3;

/** Labels every security advisory card carries, so intake routes can match them like any labeled issue. */
export function securityAdvisoryLabels(severity: string | null): string[] {
  return ['security', 'advisory', ...(severity ? [`severity:${severity}`] : [])];
}

export type SecurityAdvisoryIngress = FactorySecurityAdvisoryRuleContext['advisory'];

export interface SecurityAdvisoryRulesOptions {
  projects: Pick<FactoryProjectsStorage, 'get'>;
  storage: WorkItemsStorage;
  configVersion: string;
  boards: BoardRegistry | ProjectBoardSource;
  rules?: SecurityAdvisoryEventRules;
}

export interface SecurityAdvisoryRulesIngress {
  orgId: string;
  userId: string;
  factoryProjectId: string;
  advisories: SecurityAdvisoryIngress[];
}

type IngressStatus = 'committed' | 'replayed' | 'missing';

/**
 * A first sighting of an open advisory creates its card; publishing it completes the card and closing it cancels it. An open
 * advisory that already has a card reopens it, which the intake routes apply only to a finished card.
 */
export function boardEventFor(
  context: Pick<FactorySecurityAdvisoryRuleContext, 'event' | 'advisory' | 'item'>,
): BoardEventFacts | undefined {
  if (context.event === 'advisoryClosed') {
    return { type: 'work_item.closed', reason: closeReason(context.advisory.state !== 'published') };
  }
  return context.item ? { type: 'work_item.reopened' } : { type: 'work_item.opened' };
}

export class SecurityAdvisoryRules {
  readonly #rules: SecurityAdvisoryEventRules;

  constructor(private readonly options: SecurityAdvisoryRulesOptions) {
    this.#rules = options.rules ?? defaultSecurityAdvisoryRules;
  }

  #boards(scope: StoredBoardScope): BoardRegistry {
    return toBoardSource(this.options.boards).forProject(scope);
  }

  async ingest(input: SecurityAdvisoryRulesIngress): Promise<{ status: IngressStatus; ingested: number }> {
    const project = await this.options.projects.get({ orgId: input.orgId, id: input.factoryProjectId });
    if (!project) return { status: 'missing', ingested: 0 };
    await toBoardSource(this.options.boards).load(input);

    const items = await this.options.storage.listShared({
      orgId: input.orgId,
      factoryProjectId: input.factoryProjectId,
    });
    const itemsBySourceKey = new Map(
      items
        .filter(
          item => item.externalSource?.integrationId === 'github' && item.externalSource.type === 'security-advisory',
        )
        .map(item => [item.externalSource?.externalId, item]),
    );
    const statuses: IngressStatus[] = [];
    for (const advisory of input.advisories) {
      const relatedItem = itemsBySourceKey.get(advisory.id);
      statuses.push(await this.#ingestAdvisory(input, advisory, relatedItem && structuredClone(relatedItem)));
    }
    if (statuses.includes('committed')) return { status: 'committed', ingested: statuses.length };
    if (statuses.includes('replayed')) return { status: 'replayed', ingested: statuses.length };
    return { status: 'missing', ingested: statuses.length };
  }

  async #ingestAdvisory(
    input: SecurityAdvisoryRulesIngress,
    advisory: SecurityAdvisoryIngress,
    relatedItem: Card | undefined,
    attempt = 1,
  ): Promise<IngressStatus> {
    const closed = isClosedAdvisoryState(advisory.state);
    // A published or closed advisory Factory never filed stays off the board.
    if (closed && !relatedItem) return 'missing';

    const ingressId = `security-advisory:${advisory.id}:${advisory.state}:${advisory.updatedAt}`;
    const actor = { type: 'human' as const, id: input.userId };
    const event = closed ? 'advisoryClosed' : 'advisoryObserved';
    const boards = this.#boards(input);
    const context: FactorySecurityAdvisoryRuleContext = {
      tenant: { orgId: input.orgId, projectId: input.factoryProjectId },
      actor,
      ingress: { type: 'github', id: ingressId },
      cause: `securityAdvisory.${event}`,
      causalChain: [],
      configVersion: this.options.configVersion,
      ...(relatedItem
        ? {
            item: {
              id: relatedItem.id,
              source: 'github-security-advisory',
              sourceKey: relatedItem.externalSource?.externalId ?? null,
              parentWorkItemId: relatedItem.parentWorkItemId,
              title: relatedItem.title,
              url: relatedItem.externalSource?.url ?? null,
              stages: relatedItem.stages,
              workItem: relatedItem.workItem,
              acceptedAt: relatedItem.acceptedAt,
              metadata: relatedItem.metadata,
            },
            board: boardForWorkItem(relatedItem),
            itemRevision: relatedItem.revision,
            ...rulePhaseField(boards, relatedItem),
          }
        : {}),
      ...withIntakeTarget(boards),
      event,
      advisory,
    };
    const boardEvent = boardEventFor(context);
    if (boardEvent) context.boardEvent = boardEvent;

    const rule = this.#rules[event];
    let decision: FactoryRuleDecision | void = undefined;
    let decisions: Record<string, unknown>[] = [];
    let outcome: { status: 'accepted' | 'rejected'; code?: string; reason?: string } = { status: 'accepted' };
    try {
      decision = rule ? await rule(Object.freeze(context)) : undefined;
      if (decision?.type === 'reject') {
        outcome = { status: 'rejected', code: decision.code, reason: decision.reason };
      } else if (decision) {
        decisions = validateFactoryRuleDecisions([decision]).map(entry => {
          assertFactoryDecisionTarget(entry, boards, relatedItem ? boardForWorkItem(relatedItem) : undefined);
          return { ...entry };
        });
      }
    } catch (error) {
      outcome = {
        status: 'rejected',
        code: 'rule_error',
        reason: error instanceof Error ? error.message.slice(0, 2_000) : 'Factory security advisory rule failed.',
      };
    }
    if (!decision && outcome.status === 'accepted') {
      const routed = await routeEventDecision(context, this.options.storage, {
        orgId: input.orgId,
        factoryProjectId: input.factoryProjectId,
      });
      if (routed) decisions = [{ ...routed }];
    }

    const committed = await this.options.storage.commitRuleEvaluation({
      orgId: input.orgId,
      factoryProjectId: input.factoryProjectId,
      workItemId: relatedItem?.id ?? null,
      ingress: { identity: ingressId },
      expectedRevision: relatedItem?.revision ?? null,
      actor,
      outcome,
      decisions,
      causalChain: [],
      now: new Date(),
    });
    if (committed.status === 'stale') {
      if (attempt >= MAX_STALE_RULE_ATTEMPTS) {
        throw new Error(`Factory security advisory rule evaluation for ${ingressId} kept losing revision races.`);
      }
      const fresh = relatedItem ? await this.options.storage.get({ orgId: input.orgId, id: relatedItem.id }) : null;
      if (relatedItem && !fresh) return 'missing';
      return this.#ingestAdvisory(input, advisory, fresh ?? undefined, attempt + 1);
    }
    return committed.status;
  }
}

export function attachSecurityAdvisoryRules(
  context: IntegrationContext,
): ((input: SecurityAdvisoryRulesIngress) => Promise<unknown>) | undefined {
  if (!context.runtime) return undefined;
  const rules = new SecurityAdvisoryRules({
    projects: context.storage.projects,
    storage: context.runtime.workItems,
    configVersion: context.runtime.configVersion,
    boards: context.runtime.boards,
  });
  return input => rules.ingest(input);
}
