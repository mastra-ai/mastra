import { BOARD_IDENTIFIER_RE, cardRuleGroupSchema, MAX_BOARD_IDENTIFIER_LENGTH } from '@internal/factory-contract';
import type { StoredBoardResponse } from '@mastra/client-js';
import { phaseRunFieldsValid } from '../board/phase-run-fields';

import { ruleProblem } from './rule-limits';

export type StoredBoardInfo = StoredBoardResponse['board'];
export type StoredPhaseInfo = StoredBoardInfo['phases'][number];

export type CardRule = NonNullable<StoredPhaseInfo['autoStartWhen']>;
export type PhaseKind = StoredPhaseInfo['kind'];
export type RuleField = 'autoStartWhen' | 'autoApproveWhen';
type CodeBehaviour = StoredBoardInfo['codeBehaviour'];

/** Runner context a phase gets when it names none. */
export const DEFAULT_SESSION = 'work';

/** Starts a phase on its own or by hand. Turning it off drops the cards it was limited to. */
export function withAutoStart<Phase extends { autoStart?: boolean; autoStartWhen?: unknown }>(
  phase: Phase,
  on: boolean,
): Phase {
  return { ...phase, autoStart: on, autoStartWhen: on ? phase.autoStartWhen : null };
}

/** What the config page edits and saves; everything else on the board stays as stored. */
export interface BoardDraft {
  name: string;
  description: string | null;
  icon: NonNullable<StoredBoardInfo['icon']> | null;
  phases: StoredPhaseInfo[];
}

/** The stored fields a draft edits. */
type DraftedBoard = Pick<StoredBoardInfo, 'name' | 'description' | 'icon' | 'phases'>;

export function draftOf(board: DraftedBoard): BoardDraft {
  return {
    name: board.name,
    description: board.description ?? null,
    icon: board.icon ?? null,
    // A server from before icons sends phases without the key; unset reads the same either way.
    phases: board.phases.map(phase => ({ ...phase, icon: phase.icon ?? null })),
  };
}

/** Whether `draft` differs from `board`, however each was built: unset icons and key order don't count. */
export function draftChanged(draft: BoardDraft, board: DraftedBoard): boolean {
  return sortedJson(draftOf(draft)) !== sortedJson(draftOf(board));
}

/** `value` as JSON with every object's keys sorted. */
function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry && typeof entry === 'object' && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : 1)))
      : entry,
  );
}

/**
 * The replace body that saves a draft over `board`. A replace keeps the stored icon it is not sent, matching
 * phases by key, so only a cleared one goes out as `null`. An icon never set stays out: a server from before
 * icons refuses the key. A `resumeOnChild` the edits left without its move or its working phase is dropped, as the
 * server refuses it.
 */
export function draftBody({ name, description, icon, phases }: BoardDraft, board: DraftedBoard) {
  const storedIcons = new Map(board.phases.map(phase => [phase.key, phase.icon]));
  return {
    name,
    description,
    ...iconField(icon, board.icon),
    phases: phases.map(({ icon: phaseIcon, resumeOnChild, ...phase }) => ({
      ...phase,
      ...(resumeOnChild &&
      nextPhasesOf(phase, phases).includes(resumeOnChild) &&
      phases.some(other => other.key === resumeOnChild && other.kind === 'working')
        ? { resumeOnChild }
        : {}),
      ...iconField(phaseIcon, storedIcons.get(phase.key)),
    })),
  };
}

function iconField(icon: StoredPhaseInfo['icon'], stored: StoredPhaseInfo['icon']) {
  if (icon) return { icon };
  return stored ? { icon: null } : {};
}

/** Every other phase when `nextPhases` is unset, none from a terminal phase, as the server reads it. */
export function nextPhasesOf(phase: StoredPhaseInfo, phases: readonly StoredPhaseInfo[]): string[] {
  if (phase.nextPhases != null) return phase.nextPhases;
  return phase.kind === 'terminal' ? [] : phases.filter(other => other.key !== phase.key).map(other => other.key);
}

/** Why the server would refuse a phase's "only when" rule, if it would. */
export function cardRuleProblem(rule: CardRule | null | undefined): string | undefined {
  return ruleProblem(cardRuleGroupSchema, rule);
}

/**
 * Whether the server would refuse this phase as drafted: a rule it can't read, text over its limit, a goal run count
 * out of range, an outcome without a usable key or label, or (given the board's phases) an exit tool whose approval
 * names an outcome the phase doesn't report.
 */
export function phaseHasProblem(phase: StoredPhaseInfo, phases?: readonly StoredPhaseInfo[]): boolean {
  const goal = phase.runner?.goal;
  // A rule only counts while its switch is on.
  const ruleRefused = (active: boolean, rule: CardRule | null | undefined) =>
    active && cardRuleProblem(rule) !== undefined;
  return (
    phase.name.trim() === '' ||
    !phaseRunFieldsValid(phase.runner?.instructions ?? '', goal) ||
    (phase.outcomes?.length ?? 0) > MAX_OUTCOMES ||
    outcomeProblems(phase.outcomes ?? []).some(problem => problem.key || problem.label) ||
    ruleRefused(phase.autoStart === true, phase.autoStartWhen) ||
    ruleRefused(phase.exitTool?.autoApprove === true, phase.exitTool?.autoApproveWhen) ||
    // An approval may map to no outcome (the agent then reports one), never to one the phase lacks.
    (phases !== undefined &&
      phase.kind === 'working' &&
      phase.exitTool?.approved !== undefined &&
      !approvedOutcome(phase, phases))
  );
}

/** Moves a phase to a new position. Cards start in the first phase, so it stays first. */
export function movePhase(phases: StoredPhaseInfo[], from: number, to: number): StoredPhaseInfo[] {
  if (from <= 0 || from >= phases.length) return phases;
  const target = Math.min(Math.max(to, 1), phases.length - 1);
  if (target === from) return phases;
  const next = [...phases];
  next.splice(target, 0, ...next.splice(from, 1));
  return next;
}

/** Whether a phase can change kind: the first stays resting, and a phase Factory's code handles keeps its kind. */
export function kindLocked(phases: StoredPhaseInfo[], phaseKey: string, codeBehaviour: CodeBehaviour): boolean {
  return phases[0]?.key === phaseKey || codeBehaviour?.[phaseKey] !== undefined;
}

/** Whether a phase can be removed: not one Factory's code handles, not the last, and not leaving a non-resting first. */
export function canRemovePhase(phases: StoredPhaseInfo[], phaseKey: string, codeBehaviour: CodeBehaviour): boolean {
  if (codeBehaviour?.[phaseKey] !== undefined || phases.length < 2) return false;
  return phases[0]?.key !== phaseKey || phases[1]?.kind === 'resting';
}

/** A phase with other moves. Its outcomes follow them: one going to a phase it no longer moves to is dropped. */
export function withNextPhases(phase: StoredPhaseInfo, nextPhases: string[]): StoredPhaseInfo {
  if (!phase.outcomes?.length) return { ...phase, nextPhases };
  const outcomes = phase.outcomes.filter(outcome => nextPhases.includes(outcome.to));
  return { ...phase, nextPhases, outcomes: outcomes.length > 0 ? outcomes : null };
}

/** How an exit tool call ended: each maps to one of the phase's outcomes. */
export type ExitResult = 'approved' | 'refused';

/**
 * A phase whose exit tool still names outcomes the phase reports. Once its outcomes or moves drop one, that mapping
 * clears (approval goes back to the default, refusal keeps the card), as the server refuses an outcome the phase
 * doesn't report.
 */
export function withExitOutcome(phase: StoredPhaseInfo, phases: readonly StoredPhaseInfo[]): StoredPhaseInfo {
  if (!phase.exitTool) return phase;
  const outcomes = phase.outcomes ?? defaultOutcomes(phase, phases);
  const stale = (key: string | undefined) => key !== undefined && !outcomes.some(outcome => outcome.key === key);
  const { approved, refused } = phase.exitTool;
  if (!stale(approved) && !stale(refused)) return phase;
  const exitTool = { ...phase.exitTool };
  if (stale(approved)) delete exitTool.approved;
  if (stale(refused)) delete exitTool.refused;
  return { ...phase, exitTool };
}

/** The outcome an approved call of the phase's exit tool reports, as the server picks it. */
export function approvedOutcome(phase: StoredPhaseInfo, phases: readonly StoredPhaseInfo[]): PhaseOutcome | undefined {
  return exitToolOutcome(phase.outcomes ?? defaultOutcomes(phase, phases), phase.exitTool?.approved);
}

/** Takes a phase out, and out of every move other phases list. Unset moves already mean "every other phase". */
export function removePhase(phases: StoredPhaseInfo[], phaseKey: string): StoredPhaseInfo[] {
  const remaining = phases
    .filter(phase => phase.key !== phaseKey)
    .map(phase => {
      if (phase.nextPhases?.includes(phaseKey)) {
        return withNextPhases(
          phase,
          phase.nextPhases.filter(key => key !== phaseKey),
        );
      }
      // Unset moves stay unset, but an outcome can't keep going to the removed phase.
      if (phase.outcomes?.some(outcome => outcome.to === phaseKey)) {
        const outcomes = phase.outcomes.filter(outcome => outcome.to !== phaseKey);
        return { ...phase, outcomes: outcomes.length > 0 ? outcomes : null };
      }
      return phase;
    });
  return remaining.map(phase => withExitOutcome(phase, remaining));
}

export type PhaseOutcome = NonNullable<StoredPhaseInfo['outcomes']>[number];

/** Outcomes a working phase may list, as the server limits them. */
export const MAX_OUTCOMES = 20;
const MAX_OUTCOME_LABEL = 128;

/** The outcomes a phase that lists none offers, as the server reads it: one per next phase, named after it. */
export function defaultOutcomes(phase: StoredPhaseInfo, phases: readonly StoredPhaseInfo[]): PhaseOutcome[] {
  return nextPhasesOf(phase, phases).flatMap(key => {
    const target = phases.find(other => other.key === key);
    return target ? [{ key, label: target.name, to: key }] : [];
  });
}

/** Why the server would refuse one of a phase's outcomes, by its position in the list. */
export function outcomeProblems(outcomes: readonly PhaseOutcome[]): Array<{ key?: string; label?: string }> {
  return outcomes.map((outcome, index) => {
    const taken = outcomes.filter((_, other) => other !== index).map(other => other.key);
    const key = keyProblem(outcome.key, taken);
    const label =
      outcome.label.trim() === ''
        ? 'Enter a label.'
        : outcome.label.length > MAX_OUTCOME_LABEL
          ? `Use at most ${MAX_OUTCOME_LABEL} characters.`
          : undefined;
    return { ...(key ? { key } : {}), ...(label ? { label } : {}) };
  });
}

/** The next outcome a person adds: a move none of the outcomes takes yet, under a key not in use. */
export function newOutcome(
  phase: StoredPhaseInfo,
  phases: readonly StoredPhaseInfo[],
  outcomes: readonly PhaseOutcome[],
): PhaseOutcome | undefined {
  const next = nextPhasesOf(phase, phases);
  const to = next.find(key => !outcomes.some(outcome => outcome.to === key)) ?? next[0];
  const target = phases.find(other => other.key === to);
  if (!to || !target) return undefined;
  const taken = new Set(outcomes.map(outcome => outcome.key));
  const base = keyFromName(target.name) || to;
  let key = base;
  for (let n = 2; taken.has(key); n++) {
    const suffix = `-${n}`;
    key = `${base.slice(0, MAX_BOARD_IDENTIFIER_LENGTH - suffix.length).replace(/-+$/, '')}${suffix}`;
  }
  return { key, label: target.name, to };
}

/**
 * The outcome an approved call of a phase's exit tool reports: the one the phase names for it. Undefined when it names
 * none; the call then names the outcome itself, or the agent reports one once the call is approved.
 */
export function exitToolOutcome(outcomes: readonly PhaseOutcome[], named?: string): PhaseOutcome | undefined {
  return named === undefined ? undefined : outcomes.find(outcome => outcome.key === named);
}

/**
 * A phase as another kind. Only a working phase has a runner, automation, an exit tool and tools; terminal moves
 * nowhere. A picked icon stays, like the name; a phase without one draws its new kind's default.
 */
export function withKind(phase: StoredPhaseInfo, kind: PhaseKind, phases: StoredPhaseInfo[]): StoredPhaseInfo {
  return {
    key: phase.key,
    name: phase.name,
    description: phase.description,
    ...(phase.icon ? { icon: phase.icon } : {}),
    kind,
    nextPhases: kind === 'terminal' ? [] : nextPhasesOf(phase, phases),
    ...(kind === 'working' ? { runner: { context: 'work' } } : {}),
  };
}

/** A key for a name: lower case, with every run of other characters as one hyphen. */
export function keyFromName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '-')
    .replace(/^[-_]+/, '')
    .slice(0, MAX_BOARD_IDENTIFIER_LENGTH)
    .replace(/-+$/, '');
}

/** Why the server would refuse this key, if it would. */
export function keyProblem(key: string, taken: readonly string[] = []): string | undefined {
  if (key === '') return 'Enter a key.';
  if (key.length > MAX_BOARD_IDENTIFIER_LENGTH) return `Use at most ${MAX_BOARD_IDENTIFIER_LENGTH} characters.`;
  if (!BOARD_IDENTIFIER_RE.test(key))
    return 'Use letters, digits, hyphens and underscores, starting with a letter or digit.';
  if (taken.includes(key)) return 'This key is already in use.';
  return undefined;
}

/** The board a new one starts from: cards wait in Backlog, an agent works them in Doing, and they end in Done. */
export function starterBoard(): BoardDraft {
  return {
    name: '',
    description: null,
    icon: null,
    phases: [
      { key: 'backlog', name: 'Backlog', kind: 'resting', nextPhases: ['doing'] },
      { key: 'doing', name: 'Doing', kind: 'working', runner: { context: 'work' }, nextPhases: ['done'] },
      { key: 'done', name: 'Done', kind: 'terminal', nextPhases: [] },
    ],
  };
}
