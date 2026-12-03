import type {
  BoardEventFacts,
  ExternalWorkItemSource,
  FactoryPlatformAlertEventName,
  FactoryPlatformAlertRuleContext,
  FactoryRuleDecision,
  PlatformAlertEvent,
} from '@internal/factory-contract';
import { boardForWorkItem, rulePhaseField, withBoardClosure, withIntakeTarget } from '../../boards/index.js';
import type { BoardRegistry } from '../../boards/index.js';
import { toBoardSource } from '../../boards/project-boards.js';
import type { ProjectBoardSource } from '../../boards/project-boards.js';
import { routeEventDecision } from '../../rules/event-rules.js';
import { assertFactoryDecisionTarget, validateFactoryRuleDecisions } from '../../rules/validation.js';
import type { StoredBoardScope } from '../../storage/domains/boards/base.js';
import type { FactoryProjectsStorage } from '../../storage/domains/projects/base.js';
import { WorkItemSourceConflictError } from '../../storage/domains/work-items/base.js';
import type { Card, WorkItemsStorage } from '../../storage/domains/work-items/base.js';
import type { IntegrationContext } from '../base.js';
import { updateCardMetadata } from './card-metadata.js';
import { alertLabels, defaultPlatformAlertRules } from './default-rules.js';
import type { PlatformAlertEventRules } from './default-rules.js';
import { alertGeneration, alertSourceKey, alertWorkKey, planAlertEvent } from './state.js';
import type {
  AlertCardState,
  AlertCardView,
  AlertPlan,
  AlertSeverity,
  AlertSlackThread,
  AlertTimelineEntry,
} from './state.js';

const MAX_STALE_RULE_ATTEMPTS = 3;
export const ALERT_INTEGRATION_ID = 'mastra-alerts';
export const DEFAULT_ALERT_SEVERITY_FLOOR: AlertSeverity = 'error';
/** Card metadata flag: `onThreadAttached` has not succeeded yet for the attached thread, so a later delivery retries it. */
const THREAD_HOOK_PENDING_KEY = 'alertThreadHookPending';

export interface PlatformAlertRulesOptions {
  projects: Pick<FactoryProjectsStorage, 'get'>;
  storage: WorkItemsStorage;
  configVersion: string;
  boards: BoardRegistry | ProjectBoardSource;
  rules?: PlatformAlertEventRules;
  severityFloor?: AlertSeverity;
  now?: () => Date;
  /**
   * Told after the alert's Slack thread is attached to a card, e.g. to bind runs that started
   * before the thread was known. Failures are logged, never fatal; a throw leaves the hook pending,
   * and the card's next delivery calls it again until it succeeds.
   */
  onThreadAttached?: (card: Card) => Promise<void>;
  /** Told when an event records a recovery on a card. Failures are logged, never fatal. */
  onRecovered?: (card: Card, at: Date) => Promise<void>;
  /** Told when an event records a fire that has not recovered on a card. Failures are logged, never fatal. */
  onFiring?: (card: Card) => Promise<void>;
}

/** Early resolves held at most; the oldest goes first. */
const MAX_EARLY_RESOLVES = 1_000;
const MAX_HELD_RESOLVE_ATTEMPTS = 3;

export interface PlatformAlertRulesIngress {
  orgId: string;
  userId: string;
  factoryProjectId: string;
  event: PlatformAlertEvent;
  /** This project's floor for this event, when its binding sets one; else the rules' own floor. */
  severityFloor?: AlertSeverity;
  /**
   * False when this project's binding doesn't take the event: it still lands on a card the project
   * already holds, but files none (a raise on an incident filed elsewhere). Default true.
   */
  createCards?: boolean;
  /**
   * True for an incident that opened and resolved while the project was unbound: a fire lands only
   * on a card that already holds the incident and files nothing (no new card, re-fire or reopen).
   * Resolves and thread links are unaffected.
   */
  filedIncidentsOnly?: boolean;
}

export interface AlertCardRef {
  workItemId: string;
  board: string;
}

export type PlatformAlertIngestResult =
  | { status: 'missing' | 'remembered' }
  /** Applied before; `card` is the card that filed the incident, when one did, so the caller can still ack. */
  | { status: 'replayed'; card?: AlertCardRef }
  /**
   * The card is committed but the dispatcher hasn't filed it yet. The caller must not move past this
   * event: later events for the alert need the card to land on.
   */
  | { status: 'pending' }
  | { status: 'rejected'; code: string }
  | {
      status: 'committed';
      workItemId: string;
      board: string;
      created: boolean;
      reopened: boolean;
      /**
       * Whether the card filed this event's incident. A resolve that overtook its `opened` is noted
       * on the alert's card without making the card the incident's, so it isn't acked as one.
       */
      filedIncident: boolean;
      /** The alert's Slack thread, when this event is the one that first gave the card one. */
      bindThread?: AlertSlackThread;
    };

/** The card metadata keys this source owns. */
export const ALERT_STATE_KEY = 'alert';
export const ALERT_TIMELINE_KEY = 'alertTimeline';

function readState(card: Card): AlertCardState | null {
  const state = card.metadata?.[ALERT_STATE_KEY];
  return state && typeof state === 'object' ? (state as AlertCardState) : null;
}

function readTimeline(card: Card): AlertTimelineEntry[] {
  const timeline = card.metadata?.[ALERT_TIMELINE_KEY];
  return Array.isArray(timeline) ? (timeline as AlertTimelineEntry[]) : [];
}

function eventName(plan: AlertPlan, event: PlatformAlertEvent): FactoryPlatformAlertEventName {
  if (plan.kind === 'create' || (plan.kind === 'reject' && event.type === 'alert.opened')) return 'alertOpened';
  switch (event.type) {
    case 'alert.opened':
      return 'alertRefired';
    case 'alert.severity_raised':
      return 'alertSeverityRaised';
    case 'alert.resolved':
      return 'alertResolved';
    case 'alert.thread_linked':
      return 'alertThreadLinked';
  }
}

/**
 * Applies Mastra Alerts events to one Factory project: one card per alert rule, kept across
 * re-fires (see `state.ts`). Every event commits under `platform-alert:<eventId>`, so a redelivered
 * or concurrently polled event replays instead of applying twice.
 */
export class PlatformAlertRules {
  readonly #rules: PlatformAlertEventRules;
  /**
   * Resolves that arrived before any card held their incident, by `org:incident`: one replayed
   * ahead of its open, or one that landed while its card was being filed. Applied once the card
   * holds the incident; dropped when the rules turn its filing down or file no card. Held in memory and bounded,
   * a lost entry just means the incident stays open on the card until its next event.
   */
  readonly #earlyResolves = new Map<string, { resolvedAt: string; event: PlatformAlertEvent; failures?: number }>();

  constructor(private readonly options: PlatformAlertRulesOptions) {
    this.#rules = options.rules ?? defaultPlatformAlertRules;
  }

  #boards(scope: StoredBoardScope): BoardRegistry {
    return toBoardSource(this.options.boards).forProject(scope);
  }

  #now(): Date {
    return this.options.now?.() ?? new Date();
  }

  /**
   * The card an event lands on: the one that filed its incident, so a late resolve or raise reaches
   * the card it belongs to, else the alert's newest card, where a new fire goes. Also returns a
   * resolve an older card remembered for the incident before it opened, so a newer card that
   * rolled over meanwhile doesn't lose it.
   */
  async #targetCard(
    input: PlatformAlertRulesIngress,
    workKey: string,
  ): Promise<{ target: { card: Card; generation: number } | null; resolvedEarly?: string }> {
    const cards = await this.#alertCards(input, workKey);
    const incidents = cards.map(({ card }) => readState(card)?.incidents[input.event.incident.id]);
    const owner = incidents.findIndex(incident => incident?.openedAt);
    const remembered = incidents.find(incident => incident && !incident.openedAt && incident.resolvedAt)?.resolvedAt;
    return {
      target: (owner >= 0 ? cards[owner] : cards[0]) ?? null,
      ...(remembered ? { resolvedEarly: remembered } : {}),
    };
  }

  /** The newest card filed for this alert's work key in the project. */
  async #latestCard(
    input: PlatformAlertRulesIngress,
    workKey: string,
  ): Promise<{ card: Card; generation: number } | null> {
    return (await this.#alertCards(input, workKey))[0] ?? null;
  }

  /** This alert's cards in the project, newest generation first. */
  async #alertCards(
    input: PlatformAlertRulesIngress,
    workKey: string,
  ): Promise<Array<{ card: Card; generation: number }>> {
    const items = await this.options.storage.listShared({
      orgId: input.orgId,
      factoryProjectId: input.factoryProjectId,
    });
    const cards: Array<{ card: Card; generation: number }> = [];
    for (const card of items) {
      const keys = [
        ...card.workItem.sources
          .filter(source => source.integrationId === ALERT_INTEGRATION_ID)
          .map(source => source.externalId),
        ...(card.externalSource?.integrationId === ALERT_INTEGRATION_ID ? [card.externalSource.externalId] : []),
      ];
      const generations = keys.map(key => alertGeneration(key, workKey)).filter(g => g !== null);
      if (generations.length) cards.push({ card, generation: Math.max(...generations) });
    }
    return cards.sort((a, b) => b.generation - a.generation);
  }

  /**
   * Makes sure the card carries its alert's Slack thread as an attached source, so a mention there
   * finds it, and that `onThreadAttached` succeeded for it. Runs on every delivery, a replay
   * included, so an attach or a hook that failed is tried again.
   */
  async #attachThread(input: PlatformAlertRulesIngress, card: Card): Promise<void> {
    const thread = readState(card)?.slackThread;
    if (!thread) return;
    const source = alertThreadSource(thread);
    const attached = card.workItem.sources.some(
      s =>
        s.integrationId === source.integrationId && s.sourceType === source.type && s.externalId === source.externalId,
    );
    const hook = this.options.onThreadAttached;
    if (attached && (!hook || card.metadata?.[THREAD_HOOK_PENDING_KEY] !== true)) return;
    const ref = { orgId: input.orgId, id: card.id, userId: input.userId };
    if (!attached) {
      // The first card to attach the thread owns it. Source keys are unique per project only, so
      // an incident filed again in another project (a severity raise past that project's floor)
      // leaves the thread with the card that has it; Slack then routes the thread unambiguously.
      const holders = await this.options.storage.listBySource({ orgId: input.orgId, source });
      if (holders.some(holder => holder.id !== card.id)) return;
      if (hook) await updateCardMetadata(this.options.storage, ref, () => ({ [THREAD_HOOK_PENDING_KEY]: true }));
      try {
        await this.options.storage.attachSource({ orgId: input.orgId, id: card.id, source, metadata: null });
      } catch (error) {
        // Another card already holds the thread: nothing to bind here.
        if (error instanceof WorkItemSourceConflictError) {
          if (hook) await updateCardMetadata(this.options.storage, ref, () => ({ [THREAD_HOOK_PENDING_KEY]: false }));
          return;
        }
        throw error;
      }
    }
    if (!hook) return;
    const fresh = await this.options.storage.get({ orgId: input.orgId, id: card.id });
    if (!fresh) return;
    await nonFatal('binding runs to the alert thread', card.id, async () => {
      await hook(fresh);
      await updateCardMetadata(this.options.storage, ref, current =>
        current.metadata?.[THREAD_HOOK_PENDING_KEY] === true ? { [THREAD_HOOK_PENDING_KEY]: false } : null,
      );
    });
  }

  /**
   * Applies a resolve held while this incident's card was being filed, now that the card holds the
   * incident. When the card still lacks the recovery afterwards (a rule error, or an overlapping
   * delivery's failed evaluation), this throws so the delivery that got here is retried, each retry
   * under its own ingress since a failed evaluation is stored. After a few failed attempts the
   * recovery is recorded without the rule, so the alert's other events aren't held up and the card
   * doesn't stay open. A rule that rejects the resolve drops it.
   */
  async #applyHeldResolve(input: PlatformAlertRulesIngress, card: Card): Promise<void> {
    const key = `${input.orgId}:${input.event.incident.id}`;
    const held = this.#earlyResolves.get(key);
    if (!held || held.event.eventId === input.event.eventId) return;
    const unresolved = (card: Card | null) => {
      const known = card && readState(card)?.incidents[input.event.incident.id];
      return !!known?.openedAt && !known.resolvedAt;
    };
    if (!unresolved(card)) return;
    const retry = held.failures ?? 0;
    const result = await this.ingest({ ...input, event: held.event }, 1, false, undefined, retry);
    if (result.status === 'rejected' && result.code !== 'rule_error') {
      this.#earlyResolves.delete(key);
      return;
    }
    if (!unresolved(await this.options.storage.get({ orgId: input.orgId, id: card.id }))) return;
    // Overlapping deliveries that hit the same failed evaluation count it once.
    held.failures = Math.max(held.failures ?? 0, retry + 1);
    if (held.failures >= MAX_HELD_RESOLVE_ATTEMPTS) {
      console.warn('[mastra-alerts] Recording a held resolve without the rules, which kept failing on it', {
        workItemId: card.id,
        incidentId: input.event.incident.id,
      });
      await this.ingest({ ...input, event: held.event }, 1, false, undefined, MAX_HELD_RESOLVE_ATTEMPTS);
      if (!unresolved(await this.options.storage.get({ orgId: input.orgId, id: card.id }))) return;
    }
    throw new Error(`Mastra Alerts rules failed on the held resolve for incident ${input.event.incident.id}.`);
  }

  #view(card: Card, boards: BoardRegistry): AlertCardView | null {
    const state = readState(card);
    if (!state) return null;
    const terminal = withBoardClosure(boards, card).boardClosure?.itemTerminal ?? false;
    const entered = card.stageHistory.at(-1)?.enteredAt;
    return {
      id: card.id,
      state,
      timeline: readTimeline(card),
      terminal,
      terminalSince: terminal && entered ? new Date(entered).toISOString() : null,
    };
  }

  /**
   * `merging` re-applies an initial fire whose card another initial fire filed first: the dispatcher
   * reused that card without this fire's alert state, so it lands as a fire on the card instead.
   */
  async ingest(
    input: PlatformAlertRulesIngress,
    attempt = 1,
    merging = false,
    /** A resolve the creation being merged had applied, so the merge doesn't lose it. */
    carriedResolve?: string,
    /**
     * Earlier failed evaluations of a held resolve; a retry is evaluated under its own ingress. At
     * the cap the resolve is recorded without the rule.
     */
    retry = 0,
  ): Promise<PlatformAlertIngestResult> {
    const { event } = input;
    // A Factory project only takes its own organization's alerts.
    if (event.organizationId !== input.orgId) return { status: 'missing' };
    const project = await this.options.projects.get({ orgId: input.orgId, id: input.factoryProjectId });
    if (!project) return { status: 'missing' };
    await toBoardSource(this.options.boards).load(input);
    const boards = this.#boards(input);

    const workKey = alertWorkKey(event.workKey);
    const { target: latest, resolvedEarly: rememberedOnCard } = await this.#targetCard(input, workKey);
    const view = latest ? this.#view(latest.card, boards) : null;
    const earlyKey = `${input.orgId}:${event.incident.id}`;
    const resolvedEarly = this.#earlyResolves.get(earlyKey)?.resolvedAt ?? rememberedOnCard ?? carriedResolve;
    const plan = planAlertEvent({
      event,
      card: view,
      now: this.#now(),
      severityFloor: input.severityFloor ?? this.options.severityFloor ?? DEFAULT_ALERT_SEVERITY_FLOOR,
      ...(resolvedEarly ? { resolvedEarly } : {}),
    });

    if (plan.kind === 'create' && input.createCards === false) return { status: 'missing' };
    if (
      input.filedIncidentsOnly &&
      (event.type === 'alert.opened' || event.type === 'alert.severity_raised') &&
      plan.kind !== 'noop' &&
      !view?.state.incidents[event.incident.id]?.openedAt
    ) {
      return { status: 'missing' };
    }
    if (plan.kind === 'noop') {
      if (plan.reason !== 'replayed' || !latest) return { status: 'missing' };
      await this.#applyHeldResolve(input, latest.card);
      await this.#attachThread(input, latest.card);
      return {
        status: 'replayed',
        ...(filedIncident(latest.card, event.incident.id)
          ? { card: { workItemId: latest.card.id, board: boardForWorkItem(latest.card) } }
          : {}),
      };
    }
    if (plan.kind === 'remember_resolve') {
      this.#earlyResolves.delete(earlyKey);
      this.#earlyResolves.set(earlyKey, { resolvedAt: plan.resolvedAt, event });
      if (this.#earlyResolves.size > MAX_EARLY_RESOLVES) {
        this.#earlyResolves.delete(this.#earlyResolves.keys().next().value!);
      }
      return { status: 'remembered' };
    }

    const ingressId = `platform-alert:${event.eventId}${merging ? ':merge' : ''}${retry ? `:retry-${retry}` : ''}`;
    const actor = { type: 'human' as const, id: input.userId };
    const name = eventName(plan, event);
    const card = plan.kind === 'update' ? latest?.card : undefined;
    const context: FactoryPlatformAlertRuleContext = {
      tenant: { orgId: input.orgId, projectId: input.factoryProjectId },
      actor,
      ingress: { type: 'platform-alert', id: ingressId },
      cause: `platform-alert.${name}`,
      causalChain: [],
      configVersion: this.options.configVersion,
      ...(card
        ? {
            item: {
              id: card.id,
              source: 'platform-alert',
              sourceKey: card.externalSource?.externalId ?? null,
              parentWorkItemId: card.parentWorkItemId,
              title: card.title,
              url: card.externalSource?.url ?? null,
              stages: card.stages,
              workItem: card.workItem,
              acceptedAt: card.acceptedAt,
              metadata: card.metadata,
            },
            board: boardForWorkItem(card),
            itemRevision: card.revision,
            ...withBoardClosure(boards, card),
            ...rulePhaseField(boards, card),
          }
        : {}),
      ...withIntakeTarget(boards),
      event: name,
      alert: event,
      sourceKey: alertSourceKey(workKey, plan.kind === 'create' ? plan.state.generation : (latest?.generation ?? 1)),
      ...(plan.kind === 'create' && plan.state.previousCardId ? { previousCardId: plan.state.previousCardId } : {}),
      severityFloor: input.severityFloor ?? this.options.severityFloor ?? DEFAULT_ALERT_SEVERITY_FLOOR,
    };
    const boardEvent: BoardEventFacts | undefined =
      plan.kind === 'create'
        ? { type: 'work_item.opened' }
        : plan.kind === 'update' && plan.reopen
          ? { type: 'work_item.reopened' }
          : undefined;
    if (boardEvent) context.boardEvent = boardEvent;

    let decisions: Record<string, unknown>[] = [];
    let outcome: { status: 'accepted' | 'rejected'; code?: string; reason?: string } = { status: 'accepted' };
    if (plan.kind === 'reject') {
      outcome = { status: 'rejected', code: plan.code, reason: plan.reason };
    } else if (retry < MAX_HELD_RESOLVE_ATTEMPTS) {
      // At the cap the rules kept failing on a held resolve: it's recorded as planned, with no decisions.
      try {
        const rule = this.#rules[name];
        const decision: FactoryRuleDecision | void = rule ? await rule(Object.freeze(context)) : undefined;
        if (decision?.type === 'reject') {
          outcome = { status: 'rejected', code: decision.code, reason: decision.reason };
        } else if (decision) {
          const withState =
            decision.type === 'upsertLinkedWorkItem' && plan.kind === 'create'
              ? {
                  ...decision,
                  metadata: {
                    ...decision.metadata,
                    [ALERT_STATE_KEY]: plan.state,
                    [ALERT_TIMELINE_KEY]: plan.timeline,
                  },
                }
              : decision;
          decisions = validateFactoryRuleDecisions([withState]).map(entry => {
            assertFactoryDecisionTarget(entry, boards, card ? boardForWorkItem(card) : undefined);
            return { ...entry };
          });
        } else if (plan.kind === 'update' && plan.reopen) {
          const routed = await routeEventDecision(context, this.options.storage, {
            orgId: input.orgId,
            factoryProjectId: input.factoryProjectId,
          });
          if (routed) decisions = [{ ...routed }];
        }
      } catch (error) {
        outcome = {
          status: 'rejected',
          code: 'rule_error',
          reason: error instanceof Error ? error.message.slice(0, 2_000) : 'Mastra Alerts rule failed.',
        };
      }
    }

    const committed = await this.options.storage.commitRuleEvaluation({
      orgId: input.orgId,
      factoryProjectId: input.factoryProjectId,
      workItemId: card?.id ?? null,
      ingress: { identity: ingressId },
      expectedRevision: card?.revision ?? null,
      actor,
      outcome,
      decisions,
      causalChain: [],
      now: this.#now(),
      // The alert state lands with the commit, at the revision it was planned from; a card that
      // moved meanwhile reports `stale` and the event is planned again.
      ...(card && plan.kind === 'update' && outcome.status === 'accepted'
        ? {
            cardMetadata: {
              userId: input.userId,
              metadata: {
                labels: alertLabels({ ...event, incident: { ...event.incident, severity: plan.state.severity } }),
                severity: plan.state.severity,
                [ALERT_STATE_KEY]: plan.state,
                [ALERT_TIMELINE_KEY]: plan.timeline,
              },
            },
          }
        : {}),
    });
    if (committed.status === 'stale') {
      if (attempt >= MAX_STALE_RULE_ATTEMPTS) {
        throw new Error(`Mastra Alerts rule evaluation for ${ingressId} kept losing revision races.`);
      }
      return this.ingest(input, attempt + 1, merging, carriedResolve, retry);
    }
    if (committed.status === 'missing') return { status: 'missing' };
    if (committed.status === 'replayed') {
      const prior = committed.result;
      const queued = Array.isArray(prior.decisions) && prior.decisions.length > 0;
      if (plan.kind === 'create') {
        // A create that replays has no card yet (else the planner would have seen it): still being
        // filed, unless the rules queued no card at all.
        if (prior.status === 'accepted' && queued) return { status: 'pending' };
        this.#earlyResolves.delete(earlyKey);
        return NOT_FILED;
      }
      // This event first planned a create, but its card was filed by another initial fire, without
      // this one's alert state (the planner didn't find the event on it): apply it as a fire.
      if (!merging && prior.status === 'accepted' && prior.itemId == null && queued) {
        return this.ingest(input, 1, true, createdResolve(prior.decisions as unknown[], event.incident.id));
      }
      if (card) await this.#attachThread(input, card);
      // An overlapping delivery's rejection, so a held resolve the rules turned down isn't retried.
      if (prior.status === 'rejected') return { status: 'rejected', code: String(prior.code ?? 'rejected') };
      return { status: 'replayed' };
    }
    if (outcome.status === 'rejected') {
      // A rule that turned the filing down; a below-floor fire isn't one, since a later raise can still file it.
      if (plan.kind === 'create') this.#earlyResolves.delete(earlyKey);
      return { status: 'rejected', code: outcome.code ?? 'rejected' };
    }
    // Forget a remembered resolve only once this commit recorded it: a thread-only update doesn't,
    // and one that arrived while this event was being planned is newer than what it carries.
    const remembered = this.#earlyResolves.get(earlyKey)?.resolvedAt;
    if (
      remembered &&
      (plan.kind === 'create' || plan.kind === 'update') &&
      plan.state.incidents[event.incident.id]?.resolvedAt === remembered
    ) {
      this.#earlyResolves.delete(earlyKey);
    }

    if (plan.kind === 'create') {
      if (decisions.length === 0) {
        this.#earlyResolves.delete(earlyKey);
        return NOT_FILED;
      }
      const filed = await this.#latestCard(input, workKey);
      if (!filed || filed.generation !== plan.state.generation) return { status: 'pending' };
      if (!readState(filed.card)?.seenEventIds.includes(event.eventId)) {
        return this.ingest(input, 1, true, plan.state.incidents[event.incident.id]?.resolvedAt ?? undefined);
      }
      await this.#applyHeldResolve(input, filed.card);
      await this.#attachThread(input, filed.card);
      return {
        status: 'committed',
        workItemId: filed.card.id,
        board: boardForWorkItem(filed.card),
        created: true,
        reopened: false,
        filedIncident: true,
        ...(plan.state.slackThread ? { bindThread: plan.state.slackThread } : {}),
      };
    }
    if (!card || plan.kind !== 'update') return { status: 'missing' };
    const updated = await this.options.storage.get({ orgId: input.orgId, id: card.id });
    if (updated && plan.recovered && this.options.onRecovered) {
      const onRecovered = this.options.onRecovered;
      // When the incident resolved, not when Factory heard about it.
      const resolvedAt = plan.state.incidents[event.incident.id]?.resolvedAt;
      const at = resolvedAt ? new Date(resolvedAt) : this.#now();
      await nonFatal('recording the recovery in Slack', card.id, () => onRecovered(updated, at));
    }
    if (updated && plan.firing && this.options.onFiring) {
      const onFiring = this.options.onFiring;
      await nonFatal('recording the fire in Slack', card.id, () => onFiring(updated));
    }
    if (updated) await this.#attachThread(input, updated);
    return {
      status: 'committed',
      workItemId: card.id,
      board: boardForWorkItem(card),
      created: false,
      reopened: plan.reopen,
      filedIncident: filedIncident(updated ?? card, event.incident.id),
      ...(plan.bindThread ? { bindThread: plan.bindThread } : {}),
    };
  }
}

/** The resolve a queued creation recorded for the incident, read back from its stored decision. */
function createdResolve(decisions: unknown[], incidentId: string): string | undefined {
  for (const decision of decisions) {
    const metadata = (decision as { metadata?: Record<string, unknown> } | null)?.metadata;
    const state = metadata?.[ALERT_STATE_KEY] as AlertCardState | undefined;
    const resolvedAt = state?.incidents?.[incidentId]?.resolvedAt;
    if (resolvedAt) return resolvedAt;
  }
  return undefined;
}

/** Rules accepted the event but queued no card: nothing to wait for. */
const NOT_FILED: PlatformAlertIngestResult = { status: 'rejected', code: 'not_filed' };

/** The card holds the incident as one it filed, not only a resolve that came before its `opened`. */
function filedIncident(card: Card, incidentId: string): boolean {
  return !!readState(card)?.incidents[incidentId]?.openedAt;
}

/** Runs a hook whose failure, thrown or rejected, must not fail an event that already committed. */
async function nonFatal(what: string, workItemId: string, hook: () => Promise<void>): Promise<void> {
  try {
    await hook();
  } catch (error) {
    console.warn(`[mastra-alerts] ${what} failed`, {
      workItemId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The card source for an alert's Slack thread; `externalId` is the chat thread id. */
export function alertThreadSource(thread: AlertSlackThread): ExternalWorkItemSource {
  return {
    integrationId: 'slack',
    type: 'slack-thread',
    workspaceId: thread.teamId,
    externalId: `slack:${thread.channelId}:${thread.ts}`,
  };
}

/** The open Mastra Alerts card a Slack thread belongs to, or null. */
export async function findAlertCardForThread(
  storage: Pick<WorkItemsStorage, 'getBySource'>,
  thread: { teamId: string; threadId: string },
): Promise<Card | null> {
  const card = await storage.getBySource({
    integrationId: 'slack',
    type: 'slack-thread',
    workspaceId: thread.teamId,
    externalId: thread.threadId,
  });
  return card?.externalSource?.integrationId === ALERT_INTEGRATION_ID ? card : null;
}

export function attachPlatformAlertRules(
  context: IntegrationContext,
  hooks: Pick<PlatformAlertRulesOptions, 'onThreadAttached' | 'onRecovered' | 'onFiring'> = {},
): ((input: PlatformAlertRulesIngress) => Promise<PlatformAlertIngestResult>) | undefined {
  if (!context.runtime) return undefined;
  const rules = new PlatformAlertRules({
    projects: context.storage.projects,
    storage: context.runtime.workItems,
    configVersion: context.runtime.configVersion,
    boards: context.runtime.boards,
    ...hooks,
  });
  return input => rules.ingest(input);
}
