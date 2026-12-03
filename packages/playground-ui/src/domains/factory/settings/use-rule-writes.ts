import type { IntakeRouteInfo } from '@mastra/client-js';
import { FactoryRequestError } from '@mastra/client-js';
import type { IntakeRouteWriteResult, RouteWrite } from '@mastra/react/hooks/factory';
import { useState } from 'react';

import { laneRules, reorderWithin } from '..';
import type { RuleEvent } from '..';
import { boardRulesOf } from './canvas-model';
import { slotAboveCatchAll } from './rule-draft';
import type { RuleDraft } from './rule-draft';
import { toast } from '@/ds/components/Toaster';

const STALE_CODES: Record<string, true> = {
  revision_mismatch: true,
  intake_route_set_mismatch: true,
  intake_route_not_found: true,
};

export const CHANGED_FIRST =
  'Someone else changed this rule first. It now shows their version; make your change again.';
export const DELETED_FIRST = 'Someone else deleted this rule first.';

function isStale(error: unknown): boolean {
  return error instanceof FactoryRequestError && error.code !== undefined && STALE_CODES[error.code] === true;
}

function failureMessage(error: unknown): string {
  if (isStale(error)) {
    return 'Someone else changed these rules first. They have been reloaded; try again.';
  }
  return error instanceof Error ? error.message : 'The change didn’t save.';
}

export type SaveOutcome =
  | { kind: 'saved' }
  /** Someone changed the rule first: their version shows once the rules reload, instead of resending this one. */
  | { kind: 'fresh' }
  /** Someone deleted the rule first. */
  | { kind: 'gone' }
  | { kind: 'failed'; message: string };

/** The instant writes answer with the project's rules after the change; undefined when it failed or they didn't read. */
export interface RuleWrites {
  pending: boolean;
  move: (boardKey: string, event: RuleEvent, from: number, to: number) => Promise<IntakeRouteInfo[] | undefined>;
  toggle: (rule: IntakeRouteInfo, enabled: boolean) => Promise<IntakeRouteInfo[] | undefined>;
  /** Whether the rule is gone now: deleted here, or by someone else first. */
  remove: (rule: IntakeRouteInfo) => Promise<boolean>;
  /**
   * Saves the whole rule: `rule` is the version the edit started from, so a change someone made since comes back as
   * `fresh`. A new rule goes on `boardKey`; `onCreated` hears of it as soon as it exists, before it moves up.
   */
  save: (
    draft: RuleDraft,
    options: { rule?: IntakeRouteInfo; boardKey: string; onCreated: (rule: IntakeRouteInfo) => void },
  ) => Promise<SaveOutcome>;
}

/**
 * Sends a batch of rule writes in order and answers with the rules it created and the rules as they read after,
 * absent when that read failed. A failed batch rejects with the server's error.
 */
export type RuleWriter = (writes: RouteWrite[]) => Promise<IntakeRouteWriteResult>;

/**
 * Every change the rule panel makes, sent through the host's `onWrite`. The switch, the arrows, Delete and "Let
 * outside authors match" apply at once and say a failure in a toast; Save reports how it went so the panel can show
 * it in place. `rules` is every rule of the project, as the panel shows them.
 */
export function useRuleWrites(rules: readonly IntakeRouteInfo[], onWrite: RuleWriter): RuleWrites {
  const [running, setRunning] = useState(0);

  const write = async (changes: RouteWrite[]) => {
    setRunning(count => count + 1);
    try {
      return await onWrite(changes);
    } finally {
      setRunning(count => count - 1);
    }
  };

  const run = (changes: RouteWrite[]): Promise<IntakeRouteInfo[] | undefined> =>
    write(changes).then(
      result => result.rules,
      error => {
        toast.error(failureMessage(error));
        return undefined;
      },
    );

  const move = (boardKey: string, event: RuleEvent, from: number, to: number) => {
    const boardRules = boardRulesOf(rules, boardKey);
    const lane = laneRules(boardRules, event).map(rule => rule.id);
    return run([{ kind: 'reorder', boardKey, ids: reorderWithin(boardRules, lane, from, to) }]);
  };

  const toggle = (rule: IntakeRouteInfo, enabled: boolean) =>
    run([{ kind: 'update', id: rule.id, patch: { enabled, expectedRevision: rule.revision } }]);

  const remove = (rule: IntakeRouteInfo): Promise<boolean> =>
    write([{ kind: 'delete', id: rule.id, expectedRevision: rule.revision }]).then(
      () => {
        toast.success(`Deleted “${rule.name}”`);
        return true;
      },
      error => {
        const gone = error instanceof FactoryRequestError && error.code === 'intake_route_not_found';
        toast.error(gone ? DELETED_FIRST : failureMessage(error));
        return gone;
      },
    );

  // A new rule goes in at the end of its board's list; one under a rule that hides it would never be reached.
  // Without the rules read after the save, the ones on screen and the new rule stand in; a reorder of a changed set
  // is refused.
  const keepAboveCatchAll = async (
    created: IntakeRouteInfo,
    on: readonly RuleEvent[],
    saved: readonly IntakeRouteInfo[] | undefined,
  ) => {
    const fresh = boardRulesOf(saved ?? [...rules, created], created.target.boardKey);
    const above = slotAboveCatchAll(fresh, created.id, on);
    if (above === undefined) return;
    const ids = fresh.map(rule => rule.id);
    await write([
      {
        kind: 'reorder',
        boardKey: created.target.boardKey,
        ids: reorderWithin(fresh, ids, ids.indexOf(created.id), above),
      },
    ]);
  };

  const save: RuleWrites['save'] = async (draft, { rule, boardKey, onCreated }) => {
    try {
      if (rule) {
        await write([
          {
            kind: 'update',
            id: rule.id,
            patch: {
              name: draft.name,
              on: draft.on,
              when: draft.when,
              // A rule that joined a pull request to its issue's card keeps doing so: there is no switch for it now.
              target: { boardKey: rule.target.boardKey, ...draft.target, joinClosedIssue: rule.target.joinClosedIssue },
              expectedRevision: rule.revision,
            },
          },
        ]);
        return { kind: 'saved' };
      }
      const {
        created: [created],
        rules: saved,
      } = await write([{ kind: 'create', route: { ...draft, target: { boardKey, ...draft.target } } }]);
      // The rule exists from here on: a failed move must not leave it open to create it twice.
      if (created) {
        onCreated(created);
        await keepAboveCatchAll(created, draft.on, saved).catch(error => toast.error(failureMessage(error)));
      }
      return { kind: 'saved' };
    } catch (error) {
      if (rule && isStale(error)) {
        const gone = error instanceof FactoryRequestError && error.code === 'intake_route_not_found';
        return gone ? { kind: 'gone' } : { kind: 'fresh' };
      }
      return { kind: 'failed', message: failureMessage(error) };
    }
  };

  return { pending: running > 0, move, toggle, remove, save };
}
