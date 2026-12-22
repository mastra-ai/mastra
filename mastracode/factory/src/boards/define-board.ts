import {
  cardRuleGroupSchema,
  evaluateRuleGroup,
  FACTORY_GITHUB_EVENTS,
  FACTORY_GITLAB_EVENTS,
  FACTORY_INCIDENTIO_EVENTS,
  FACTORY_JIRA_EVENTS,
  FACTORY_LINEAR_EVENTS,
  IDENTIFIER_RE,
  phaseModelSchema,
  phaseToolsSchema,
} from '@internal/factory-contract';
import type {
  PhaseModel,
  BoardPhaseKind,
  FactoryGithubEventName,
  FactoryGithubRuleContext,
  FactoryGitLabEventName,
  FactoryGitLabRuleContext,
  FactoryIncidentioEventName,
  FactoryIncidentioRuleContext,
  FactoryJiraEventName,
  FactoryJiraRuleContext,
  FactoryLinearEventName,
  FactoryLinearRuleContext,
  FactoryRuleHandler,
  FactoryToolResultRuleContext,
  RuleFacts,
  RuleGroup,
} from '@internal/factory-contract';
import { storedIconFormatSchema } from '@internal/icons';
import type { IconAppearance, StoredIcon } from '@internal/icons';
import { CODE_AGENT_ID } from '@mastra/code-sdk/constants';
import {
  isAgentId,
  isBoardIdentifier,
  isMiscasedCodeAgentId,
  MAX_ROLE_LENGTH,
  MAX_SKILL_NAME_LENGTH,
  MAX_TOOL_NAME_LENGTH,
  SKILL_NAME_RE,
} from '../rules/validation.js';
import type { BoardTransitionPolicy } from './transition-policy.js';

/** Runs when an agent seated on this board completes the named tool. */
export type BoardToolResultRuleHandler = FactoryRuleHandler<FactoryToolResultRuleContext>;
export type BoardToolRule = { readonly onResult: BoardToolResultRuleHandler };
export type BoardToolRules = Readonly<Record<string, BoardToolRule>>;

/**
 * A board's handler for one integration event. `null` switches the integration default off
 * for cards on this board only.
 */
type BoardEventHandlerMap<EventName extends string, Context> = Readonly<
  Partial<Record<EventName, FactoryRuleHandler<Context> | null>>
>;

/**
 * How cards on this board react to integration events, keyed by integration then event.
 * Consulted for events bound to a card on this board, ahead of the integration default: a
 * decision wins, `null` switches the default off, and no decision leaves the default in force.
 */
export interface BoardEventRules {
  readonly github?: BoardEventHandlerMap<FactoryGithubEventName, FactoryGithubRuleContext>;
  readonly gitlab?: BoardEventHandlerMap<FactoryGitLabEventName, FactoryGitLabRuleContext>;
  readonly linear?: BoardEventHandlerMap<FactoryLinearEventName, FactoryLinearRuleContext>;
  readonly jira?: BoardEventHandlerMap<FactoryJiraEventName, FactoryJiraRuleContext>;
  readonly incidentio?: BoardEventHandlerMap<FactoryIncidentioEventName, FactoryIncidentioRuleContext>;
}
export type BoardEventIntegration = keyof BoardEventRules;

const BOARD_EVENT_NAMES: Readonly<Record<BoardEventIntegration, readonly string[]>> = {
  github: FACTORY_GITHUB_EVENTS,
  gitlab: FACTORY_GITLAB_EVENTS,
  linear: FACTORY_LINEAR_EVENTS,
  jira: FACTORY_JIRA_EVENTS,
  incidentio: FACTORY_INCIDENTIO_EVENTS,
};

/** The agent Factory runs itself, and the one a phase runs on unless it names another. */
export const FACTORY_AGENT_ID = CODE_AGENT_ID;

/** The session context a working phase runs in when it names none. */
export const DEFAULT_PHASE_CONTEXT = 'work';
/**
 * Seat review runs sit in. Review skills load only in it, it is the only seat granted the verdict
 * tool, and its sessions check out code the author wrote, so they never trust that checkout's
 * instruction files. A runner context, not a phase key: any board's phases may run in it.
 */
export const REVIEW_CONTEXT = 'review';

/** Who runs a working phase, and with what. */
export interface BoardPhaseRunner {
  /**
   * The agent that runs the phase; omitted means `code-agent`, the only agent Factory runs.
   * Another agent is for a host that serves boards on Factory storage and runs the cards itself:
   * `MastraFactory` refuses a board that names one, since it would never run that phase.
   */
  readonly agentId?: string;
  /**
   * What the code agent runs the phase on: one of the packs the project's work-item runs use, by
   * its id (`{ kind: 'pack', packId }`), or a single model with its thinking level
   * (`{ kind: 'model', modelId, thinkingLevel }`). A pack is a reference: its models stay in the
   * set. Omitted, or naming a pack that left the set, means the set's default pack. Ignored on a
   * phase another agent runs. A pack or a model a person picked for the session wins.
   */
  readonly model?: PhaseModel;
  /**
   * Skill started when a card enters the phase. Without one, entering a `code-agent` phase starts
   * no run, and another agent's phase is prompted with the card and the runner's instructions.
   */
  readonly skill?: string;
  /**
   * The session the phase runs in. Phases naming the same context share one session per card;
   * a different context gets its own. Defaults to `work`.
   */
  readonly context?: string;
  /** Appended to every run the phase starts. */
  readonly instructions?: string;
  /**
   * Pursue the phase's work as a goal: the run's thread holds `objective` and the agent's goal
   * judge keeps it working until the objective is met. The judge sees only this text and the
   * latest messages, so it must say when the work is done.
   */
  readonly goal?: BoardPhaseGoal;
}

/** The objective a phase's runs pursue, judged in-loop until met. */
export interface BoardPhaseGoal {
  readonly objective: string;
  /** Judged turns before the goal pauses for a person; defaults to the agent's setting. */
  readonly maxRuns?: number;
}

/**
 * A verdict the session working a phase can report on it, and the phase that verdict sends the
 * card to. The session reports it with `factory_report_outcome`; Factory moves the card once the
 * session's run ends.
 */
export interface BoardPhaseOutcome<PhaseId extends string = string> {
  /** What the session reports, e.g. `advance`. */
  readonly key: string;
  /** What the outcome means, shown to the session and to people, e.g. "Plan approved". */
  readonly label: string;
  /** One of the phase's `nextPhases`. */
  readonly to: PhaseId;
}

/**
 * The tool whose call ends a working phase. A call naming one of the phase's outcomes reports it;
 * otherwise an approved call reports `approved` and a refused one `refused`. A call that throws
 * reports nothing. Factory moves the card once the run ends.
 */
export interface BoardPhaseExitTool {
  readonly id: string;
  /**
   * Answer the approval the tool waits for without a person. Factory sessions run other tools
   * without asking, so today this applies to `submit_plan`. Defaults to false.
   */
  readonly autoApprove?: boolean;
  /** With `autoApprove`, only cards this matches are approved without a person. */
  readonly autoApproveWhen?: RuleGroup;
  /**
   * The outcome the phase reports when the tool's call is approved: it ran and did not refuse.
   * Without one, the call reports the outcome it names (`exitOutcome`), or an approval reports
   * nothing and the session reports the outcome with `factory_report_outcome`.
   */
  readonly approved?: string;
  /**
   * The outcome the phase reports when the call is refused, by the person or rule answering it or
   * by the tool returning `exitRefused`. Without one, a refusal keeps the card in the phase and the
   * agent goes on.
   */
  readonly refused?: string;
}

/** `Icon` is what the phase may name; see {@link BoardConfig}. */
type BoardPhaseBase<PhaseId extends string, Icon extends StoredIcon> = {
  readonly name?: string;
  /** @deprecated Use `name`. */
  readonly title?: string;
  readonly description?: string;
  /** The phase's icon and hue; without one the phase draws the default for its kind. */
  readonly icon?: Icon;
  /** Phases a card may move to from here. */
  readonly nextPhases?: readonly PhaseId[];
  /** @deprecated List the phase in `nextPhases`. */
  readonly next?: PhaseId;
  /**
   * On a working phase, the outcomes its session may report, each going to one of `nextPhases`.
   * Without them the session may report one outcome per next phase, keyed by that phase.
   *
   * The deprecated map form (`{ approve: 'done' }`), on any phase, only adds its targets to `nextPhases`.
   */
  readonly outcomes?: readonly BoardPhaseOutcome[] | Readonly<Record<string, string>>;
  /** @deprecated Ignored; a phase starts its run from `runner.skill`. */
  readonly onEnter?: Readonly<Record<string, unknown>>;
  /** @deprecated Ignored; a phase starts its run from `runner.skill`. */
  readonly onExit?: Readonly<Record<string, unknown>>;
};

type WorkingPhaseFields = {
  readonly runner?: BoardPhaseRunner;
  /** @deprecated Use `runner.context`. */
  readonly role?: string;
  /** Runs start without anyone approving them. The board, not a project setting, decides this. */
  readonly autoStart?: boolean;
  /** With `autoStart`, only cards this matches start on their own. */
  readonly autoStartWhen?: RuleGroup;
  /** A bare tool name is shorthand for `{ id }`, with nothing approved on a person's behalf. */
  readonly exitTool?: string | BoardPhaseExitTool;
  /**
   * Session tools, by id, this phase grants. Once a phase of the board grants a tool, a session may
   * call it only for a card in a phase that grants it; a tool no phase grants stays open to every phase.
   */
  readonly tools?: readonly string[];
};

type NonWorkingPhaseFields = {
  readonly runner?: never;
  readonly role?: never;
  readonly autoStart?: never;
  readonly autoStartWhen?: never;
  readonly exitTool?: never;
  readonly tools?: never;
};

/** A phase as a board declares it. */
export type BoardPhaseDefinition<PhaseId extends string, Icon extends StoredIcon = IconAppearance> =
  | (BoardPhaseBase<PhaseId, Icon> &
      NonWorkingPhaseFields & {
        readonly kind: 'resting';
        /** The working phase a card waiting here goes back to when one of its child cards finishes. */
        readonly resumeOnChild?: PhaseId;
      })
  | (BoardPhaseBase<PhaseId, Icon> & WorkingPhaseFields & { readonly kind: 'working'; readonly resumeOnChild?: never })
  | (BoardPhaseBase<PhaseId, Icon> &
      NonWorkingPhaseFields & { readonly kind: 'terminal'; readonly resumeOnChild?: never });

type ResolvedPhaseBase<PhaseId extends string, Icon extends StoredIcon> = {
  readonly name: string;
  /** @deprecated Use `name`; kept equal to it for code written against older Factory versions. */
  readonly title: string;
  readonly description?: string;
  /** Always well-formed; a stored board may name an icon this build does not know. */
  readonly icon?: Icon;
  /** Every phase a card may move to from here. */
  readonly nextPhases: readonly PhaseId[];
  /** @deprecated Use `nextPhases`; set when the phase declared `next`. */
  readonly next?: PhaseId;
};

/**
 * A phase as the board resolved it: deprecated fields are replaced by their new names, so
 * only the new structure leaves `defineBoard()`, and a resolved phase can be declared again.
 */
export type BoardPhase<PhaseId extends string, Icon extends StoredIcon = StoredIcon> =
  | (ResolvedPhaseBase<PhaseId, Icon> & { readonly kind: 'resting'; readonly resumeOnChild?: PhaseId })
  | (ResolvedPhaseBase<PhaseId, Icon> & {
      readonly kind: 'working';
      readonly runner: Readonly<BoardPhaseRunner & { agentId: string; context: string }>;
      /** @deprecated Use `runner.context`; kept equal to it. */
      readonly role: string;
      readonly autoStart?: boolean;
      readonly autoStartWhen?: RuleGroup;
      readonly exitTool?: Readonly<{
        id: string;
        autoApprove: boolean;
        autoApproveWhen?: RuleGroup;
        /** Unset when no outcome follows from the phase: the session reports one after approval. */
        approved?: string;
        refused?: string;
      }>;
      readonly tools?: readonly string[];
      /** The outcomes the phase declares; {@link phaseOutcomes} gives the defaults when unset. */
      readonly outcomes?: readonly BoardPhaseOutcome[];
    })
  | (ResolvedPhaseBase<PhaseId, Icon> & { readonly kind: 'terminal' });

type ResolvedRunner = Extract<BoardPhase<string>, { kind: 'working' }>['runner'];
type ResolvedExitTool = Extract<BoardPhase<string>, { kind: 'working' }>['exitTool'];

export interface BoardTransition<PhaseId extends string> {
  /** Always null: boards no longer name their moves. */
  readonly outcome: null;
  readonly to: PhaseId;
}

export interface BoardDefinition<BoardId extends string, PhaseId extends string, Icon extends StoredIcon = StoredIcon> {
  readonly id: BoardId;
  readonly name: string;
  /** @deprecated Use `name`; kept equal to it for code written against older Factory versions. */
  readonly title: string;
  readonly description?: string;
  /** Always well-formed; a stored board may name an icon this build does not know. */
  readonly icon?: Icon;
  readonly initialPhase: PhaseId;
  readonly phases: Readonly<Record<PhaseId, BoardPhase<PhaseId, Icon>>>;
  readonly transitions: Readonly<Record<PhaseId, readonly BoardTransition<PhaseId>[]>>;
  /** Tool-result rules keyed by tool name; empty when the board declares none. */
  readonly tools: BoardToolRules;
  /** Integration event handlers for cards on this board; empty when the board declares none. */
  readonly events: BoardEventRules;
  /** @deprecated Express the flow with each phase's `nextPhases` and `exitTool`; still enforced when set. */
  readonly transitionPolicy?: BoardTransitionPolicy;
  allowsTransition(from: PhaseId, to: PhaseId): boolean;
  /** Declared kind of a phase, or undefined when the board has no such phase. */
  phaseKind(phase: string): BoardPhaseKind | undefined;
  isWorking(phase: string): boolean;
  isTerminal(phase: string): boolean;
  /** Session context of a working phase; undefined for resting/terminal/unknown phases. */
  contextForPhase(phase: string): string | undefined;
  /** First working phase, in declaration order, whose runner runs in `context`. */
  phaseForContext(context: string): PhaseId | undefined;
  /**
   * Whether the phase's runs start without anyone approving them, for a card with these facts
   * (`cardRuleFacts`). A phase with a start condition never starts on its own without facts.
   */
  startsAutomatically(phase: string, facts?: RuleFacts): boolean;
}

/**
 * `Icon` is what the board may name: a known icon when an author declares it, any well-formed icon
 * when a stored definition compiles through the same path.
 */
type BoardConfig<
  BoardId extends string,
  Phases extends Record<string, BoardPhaseDefinition<keyof Phases & string, Icon>>,
  Icon extends StoredIcon = IconAppearance,
> = {
  id: BoardId;
  name?: string;
  /** @deprecated Use `name`. */
  title?: string;
  description?: string;
  /** The board's icon and hue; without one the board draws the default board icon. */
  icon?: Icon;
  initialPhase: keyof Phases & string;
  phases: Phases;
  tools?: Record<string, BoardToolRule>;
  events?: BoardEventRules;
  /** @deprecated Express the flow with each phase's `nextPhases` and `exitTool`; still enforced when set. */
  transitionPolicy?: BoardTransitionPolicy;
};

export class BoardDefinitionError extends Error {
  override name = 'BoardDefinitionError';
}

const PHASE_KINDS: ReadonlySet<string> = new Set<BoardPhaseKind>(['resting', 'working', 'terminal']);

function validateBoardIdentifier(value: unknown, label: string): void {
  if (!isBoardIdentifier(value)) {
    throw new BoardDefinitionError(`${label} must be a valid board identifier.`);
  }
}

const MAX_NAME_LENGTH = 128;
const MAX_DESCRIPTION_LENGTH = 2_000;
const MAX_INSTRUCTIONS_LENGTH = 1_000;
const MAX_GOAL_OBJECTIVE_LENGTH = 2_000;
const MAX_GOAL_RUNS = 50;
const RUNNER_KEYS: ReadonlySet<string> = new Set(['agentId', 'model', 'skill', 'context', 'instructions', 'goal']);
const GOAL_KEYS: ReadonlySet<string> = new Set(['objective', 'maxRuns']);
const EXIT_TOOL_KEYS: ReadonlySet<string> = new Set(['id', 'autoApprove', 'autoApproveWhen', 'approved', 'refused']);
const WORKING_ONLY_FIELDS = ['runner', 'autoStart', 'autoStartWhen', 'exitTool', 'tools'] as const;
const MOVE_TOOLS = ['factory_transition_work_item', 'factory_report_outcome'];

/** The review tools phases granted before reviews ended with outcomes; no session has them now. */
export const RETIRED_PHASE_TOOLS: ReadonlySet<string> = new Set([
  'factory_record_review_verdict',
  'factory_review_source',
]);

/** Tools that move a card or end its phase: granting one would leave every other phase unable to move cards. */
const UNGRANTABLE_TOOLS: ReadonlySet<string> = new Set([...MOVE_TOOLS, 'factory_self_review']);

function resolvePhaseTools(label: string, value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  const retired = Array.isArray(value) ? value.find(tool => RETIRED_PHASE_TOOLS.has(tool)) : undefined;
  if (retired)
    throw new BoardDefinitionError(`${label} tools: ${retired} is not a tool a phase grants; it was retired.`);
  const moving = Array.isArray(value) ? value.find(tool => UNGRANTABLE_TOOLS.has(tool)) : undefined;
  if (moving)
    throw new BoardDefinitionError(
      `${label} tools: ${moving} moves cards, so every phase keeps it; set it as the phase's exitTool to end the phase with it.`,
    );
  const parsed = phaseToolsSchema.safeParse(value);
  if (!parsed.success) {
    throw new BoardDefinitionError(
      `${label} tools: ${parsed.error.issues.map(issue => issue.message).join(' ')} Pass a list of tool ids.`,
    );
  }
  return parsed.data.length ? Object.freeze([...parsed.data]) : undefined;
}

/** `name`, falling back to the deprecated `title`; both may be set only to the same text. */
function resolveName(name: unknown, title: unknown, label: string): string {
  if (name !== undefined && title !== undefined && name !== title) {
    throw new BoardDefinitionError(`${label} sets both name and title; drop the deprecated title.`);
  }
  const value = name ?? title;
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > MAX_NAME_LENGTH) {
    throw new BoardDefinitionError(`${label} must declare a name.`);
  }
  return value;
}

function optionalText(value: unknown, label: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) {
    throw new BoardDefinitionError(`${label} must be non-empty text of at most ${max} characters.`);
  }
  return value;
}

/**
 * A declared icon, checked for format only: a stored board compiles through here too, and may name
 * an icon a newer UI added.
 */
function resolveIcon<Icon extends StoredIcon>(value: Icon | undefined, label: string): Icon | undefined {
  if (value === undefined) return undefined;
  const parsed = storedIconFormatSchema.safeParse(value);
  if (!parsed.success) {
    throw new BoardDefinitionError(
      `${label} must be { name, hue? }, a kebab-case name and a whole hue from 0 to 359: ${parsed.error.issues[0]?.message}`,
    );
  }
  return Object.freeze({ ...value });
}

function ruleGroup(value: unknown, label: string): RuleGroup | undefined {
  if (value === undefined) return undefined;
  const parsed = cardRuleGroupSchema.safeParse(value);
  if (!parsed.success) {
    throw new BoardDefinitionError(`${label} is not a valid condition: ${parsed.error.issues[0]?.message}`);
  }
  return parsed.data;
}

function isContext(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ROLE_LENGTH && IDENTIFIER_RE.test(value);
}

function resolveRunner(phaseId: string, phase: BoardPhaseDefinition<string, StoredIcon>): ResolvedRunner {
  const runner: unknown = phase.runner ?? {};
  if (!isPlainObject(runner) || Object.keys(runner).some(key => !RUNNER_KEYS.has(key))) {
    throw new BoardDefinitionError(
      `Phase "${phaseId}" runner may only set agentId, model, skill, context, instructions and goal.`,
    );
  }
  const role: unknown = phase.role;
  if (role !== undefined && runner.context !== undefined && role !== runner.context) {
    throw new BoardDefinitionError(`Phase "${phaseId}" sets both role and runner.context; drop the deprecated role.`);
  }
  const context = runner.context ?? role ?? DEFAULT_PHASE_CONTEXT;
  if (!isContext(context)) throw new BoardDefinitionError(`Working phase "${phaseId}" must declare a valid context.`);
  // Only the id's shape is checked here: which agents exist is the host's to say, per write.
  const agentId = runner.agentId ?? FACTORY_AGENT_ID;
  if (!isAgentId(agentId)) {
    throw new BoardDefinitionError(
      isMiscasedCodeAgentId(agentId)
        ? `Phase "${phaseId}" runner.agentId must be "${FACTORY_AGENT_ID}" in lower case.`
        : `Phase "${phaseId}" runner.agentId must be an agent id.`,
    );
  }
  // Only the shape is checked here too: which packs exist changes without the board changing.
  const parsedModel = runner.model === undefined ? undefined : phaseModelSchema.safeParse(runner.model);
  if (parsedModel && !parsedModel.success) {
    throw new BoardDefinitionError(
      `Phase "${phaseId}" runner.model must be { kind: 'pack', packId } or { kind: 'model', modelId: 'provider/model', thinkingLevel }.`,
    );
  }
  const model = parsedModel?.data;
  const skill = runner.skill;
  if (
    skill !== undefined &&
    (typeof skill !== 'string' || skill.length > MAX_SKILL_NAME_LENGTH || !SKILL_NAME_RE.test(skill))
  ) {
    throw new BoardDefinitionError(`Phase "${phaseId}" runner.skill must be a skill name.`);
  }
  const instructions = optionalText(
    runner.instructions,
    `Phase "${phaseId}" runner.instructions`,
    MAX_INSTRUCTIONS_LENGTH,
  );
  const goal = resolveGoal(phaseId, runner.goal);
  if (goal !== undefined && skill === undefined && agentId === FACTORY_AGENT_ID) {
    throw new BoardDefinitionError(
      `Phase "${phaseId}" runner.goal needs runner.skill: the skill's run pursues the goal.`,
    );
  }
  return Object.freeze({
    agentId,
    context,
    ...(model !== undefined ? { model: Object.freeze(model) } : {}),
    ...(skill !== undefined ? { skill } : {}),
    ...(instructions !== undefined ? { instructions } : {}),
    ...(goal !== undefined ? { goal } : {}),
  });
}

function resolveGoal(phaseId: string, value: unknown): BoardPhaseGoal | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value) || Object.keys(value).some(key => !GOAL_KEYS.has(key))) {
    throw new BoardDefinitionError(`Phase "${phaseId}" runner.goal may only set objective and maxRuns.`);
  }
  const objective = optionalText(
    value.objective,
    `Phase "${phaseId}" runner.goal.objective`,
    MAX_GOAL_OBJECTIVE_LENGTH,
  );
  if (objective === undefined) {
    throw new BoardDefinitionError(`Phase "${phaseId}" runner.goal must state an objective.`);
  }
  const maxRuns = value.maxRuns;
  if (
    maxRuns !== undefined &&
    (typeof maxRuns !== 'number' || !Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > MAX_GOAL_RUNS)
  ) {
    throw new BoardDefinitionError(
      `Phase "${phaseId}" runner.goal.maxRuns must be a whole number from 1 to ${MAX_GOAL_RUNS}.`,
    );
  }
  return Object.freeze({ objective, ...(maxRuns !== undefined ? { maxRuns } : {}) });
}

function resolveExitTool(
  phaseId: string,
  value: unknown,
): (Omit<NonNullable<ResolvedExitTool>, 'approved'> & { approved?: string }) | undefined {
  if (value === undefined) return undefined;
  const declared = typeof value === 'string' ? { id: value } : value;
  if (!isPlainObject(declared) || Object.keys(declared).some(key => !EXIT_TOOL_KEYS.has(key))) {
    throw new BoardDefinitionError(
      `Phase "${phaseId}" exitTool must be a tool name or { id, autoApprove, autoApproveWhen, approved, refused }.`,
    );
  }
  const { id, autoApprove = false } = declared;
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_TOOL_NAME_LENGTH || !IDENTIFIER_RE.test(id)) {
    throw new BoardDefinitionError(`Phase "${phaseId}" exitTool has an invalid tool name.`);
  }
  if (MOVE_TOOLS.includes(id)) {
    throw new BoardDefinitionError(`Phase "${phaseId}" cannot end with ${id}: that tool already ends the phase.`);
  }
  if (typeof autoApprove !== 'boolean') {
    throw new BoardDefinitionError(`Phase "${phaseId}" exitTool.autoApprove must be a boolean.`);
  }
  const autoApproveWhen = ruleGroup(declared.autoApproveWhen, `Phase "${phaseId}" exitTool.autoApproveWhen`);
  if (autoApproveWhen && !autoApprove) {
    throw new BoardDefinitionError(`Phase "${phaseId}" exitTool.autoApproveWhen needs autoApprove.`);
  }
  for (const field of ['approved', 'refused'] as const) {
    if (declared[field] !== undefined && typeof declared[field] !== 'string') {
      throw new BoardDefinitionError(`Phase "${phaseId}" exitTool.${field} must be an outcome key.`);
    }
  }
  return {
    id,
    autoApprove,
    ...(autoApproveWhen ? { autoApproveWhen } : {}),
    ...(declared.approved !== undefined ? { approved: declared.approved as string } : {}),
    ...(declared.refused !== undefined ? { refused: declared.refused as string } : {}),
  };
}

const OUTCOME_KEYS: ReadonlySet<string> = new Set(['key', 'label', 'to']);
export const MAX_OUTCOMES = 20;

/** A working phase's list of outcomes, each going to one of its next phases; undefined when it lists none. */
function resolveOutcomes(
  phaseId: string,
  phase: BoardPhaseDefinition<string, StoredIcon>,
  nextPhases: readonly string[],
): readonly BoardPhaseOutcome<string>[] | undefined {
  const value: unknown = phase.outcomes;
  if (value === undefined || !Array.isArray(value)) return undefined;
  const label = `Phase "${phaseId}"`;
  if (phase.kind !== 'working') {
    throw new BoardDefinitionError(`${label} is ${phase.kind}; only a working phase lists outcomes.`);
  }
  if (value.length === 0 || value.length > MAX_OUTCOMES) {
    throw new BoardDefinitionError(`${label} outcomes must list 1 to ${MAX_OUTCOMES} outcomes.`);
  }
  const keys = new Set<string>();
  const outcomes = value.map((outcome: unknown) => {
    if (!isPlainObject(outcome) || Object.keys(outcome).some(key => !OUTCOME_KEYS.has(key))) {
      throw new BoardDefinitionError(`${label} outcomes may only set key, label and to.`);
    }
    validateBoardIdentifier(outcome.key, `${label} outcome key`);
    const key = outcome.key as string;
    if (keys.has(key)) throw new BoardDefinitionError(`${label} declares outcome "${key}" more than once.`);
    keys.add(key);
    const text = optionalText(outcome.label, `${label} outcome "${key}" label`, MAX_NAME_LENGTH);
    if (text === undefined) throw new BoardDefinitionError(`${label} outcome "${key}" needs a label.`);
    const to = outcome.to;
    // An outcome naming its own phase keeps the card where it is.
    if (typeof to !== 'string' || (to !== phaseId && !nextPhases.includes(to))) {
      throw new BoardDefinitionError(
        `${label} outcome "${key}" goes to "${String(to)}", which is neither the phase itself nor one of its nextPhases (${nextPhases.join(', ') || 'none'}).`,
      );
    }
    return Object.freeze({ key, label: text, to });
  });
  return Object.freeze(outcomes);
}

function validatePhaseSemantics(phaseId: string, phase: BoardPhaseDefinition<string, StoredIcon>): void {
  if (!PHASE_KINDS.has(phase.kind as string)) {
    throw new BoardDefinitionError(`Phase "${phaseId}" must declare kind 'resting', 'working', or 'terminal'.`);
  }
  if (phase.kind !== 'resting' && (phase as { resumeOnChild?: unknown }).resumeOnChild !== undefined) {
    throw new BoardDefinitionError(`Phase "${phaseId}" is ${phase.kind} and cannot declare resumeOnChild.`);
  }
  if (phase.kind === 'working') return;
  if ((phase as { role?: unknown }).role !== undefined) {
    throw new BoardDefinitionError(`Phase "${phaseId}" is ${phase.kind} and cannot declare a role.`);
  }
  for (const field of WORKING_ONLY_FIELDS) {
    if ((phase as Record<string, unknown>)[field] !== undefined) {
      throw new BoardDefinitionError(`Phase "${phaseId}" is ${phase.kind} and cannot declare ${field}.`);
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validateToolRules(tools: unknown): BoardToolRules {
  if (tools === undefined) return Object.freeze({});
  if (!isPlainObject(tools)) throw new BoardDefinitionError('Board tools must be a plain object.');
  const frozen: Record<string, BoardToolRule> = {};
  for (const [toolName, leaf] of Object.entries(tools)) {
    if (toolName.length === 0 || toolName.length > MAX_TOOL_NAME_LENGTH || !IDENTIFIER_RE.test(toolName)) {
      throw new BoardDefinitionError(`Tool rule "${toolName}" has an invalid tool name.`);
    }
    if (!isPlainObject(leaf) || Object.keys(leaf).some(key => key !== 'onResult')) {
      throw new BoardDefinitionError(`Tool rule "${toolName}" must be an object with only onResult.`);
    }
    if (typeof leaf.onResult !== 'function') {
      throw new BoardDefinitionError(`Tool rule "${toolName}" must declare an onResult function.`);
    }
    frozen[toolName] = Object.freeze({ onResult: leaf.onResult as BoardToolResultRuleHandler });
  }
  return Object.freeze(frozen);
}

function validateEventRules(events: unknown): BoardEventRules {
  if (events === undefined) return Object.freeze({});
  if (!isPlainObject(events)) throw new BoardDefinitionError('Board events must be a plain object.');
  const frozen: Record<string, Readonly<Record<string, unknown>>> = {};
  for (const [integration, handlers] of Object.entries(events)) {
    const known = Object.hasOwn(BOARD_EVENT_NAMES, integration)
      ? BOARD_EVENT_NAMES[integration as BoardEventIntegration]
      : undefined;
    if (!known) throw new BoardDefinitionError(`Board events name unknown integration "${integration}".`);
    if (handlers === undefined) continue;
    if (!isPlainObject(handlers)) {
      throw new BoardDefinitionError(`Board events for "${integration}" must be a plain object.`);
    }
    const entries: Record<string, unknown> = {};
    for (const [event, handler] of Object.entries(handlers)) {
      if (!known.includes(event)) {
        throw new BoardDefinitionError(`Board events for "${integration}" name unknown event "${event}".`);
      }
      if (handler === undefined) continue;
      if (handler !== null && typeof handler !== 'function') {
        throw new BoardDefinitionError(`Board event handler "${integration}.${event}" must be a function or null.`);
      }
      entries[event] = handler;
    }
    frozen[integration] = Object.freeze(entries);
  }
  return Object.freeze(frozen) as BoardEventRules;
}

const warnedBoards = new Set<string>();

type DeclaredBoard = {
  readonly id: string;
  readonly name?: string;
  readonly title?: string;
  readonly transitionPolicy?: BoardTransitionPolicy;
  readonly phases: Readonly<Record<string, BoardPhaseDefinition<string, StoredIcon>>>;
};

/**
 * Deprecated fields a board declaration still relies on; `defineBoard()` maps each to its
 * replacement. A deprecated field next to its replacement adds nothing, so it is not reported:
 * that is how a resolved board, which carries both, is declared again.
 */
function deprecatedFields(config: DeclaredBoard): string[] {
  const found: string[] = [];
  if (config.title !== undefined && config.name === undefined) found.push('title → name');
  if (config.transitionPolicy !== undefined) found.push('transitionPolicy → phases.*.nextPhases and exitTool');
  for (const [phaseId, phase] of Object.entries(config.phases)) {
    if (phase.title !== undefined && phase.name === undefined) found.push(`phases.${phaseId}.title → name`);
    if (phase.next !== undefined && !phase.nextPhases?.includes(phase.next)) {
      found.push(`phases.${phaseId}.next → nextPhases`);
    }
    if (phase.role !== undefined && phase.runner?.context === undefined) {
      found.push(`phases.${phaseId}.role → runner.context`);
    }
    if (phase.outcomes !== undefined && !Array.isArray(phase.outcomes)) {
      found.push(`phases.${phaseId}.outcomes map → nextPhases, or a list of outcomes`);
    }
  }
  return found;
}

/** Fields a board declaration still passes that Factory no longer reads. */
function ignoredFields(config: DeclaredBoard): string[] {
  const found: string[] = [];
  for (const [phaseId, phase] of Object.entries(config.phases)) {
    for (const field of ['onEnter', 'onExit'] as const) {
      if (phase[field] !== undefined) found.push(`phases.${phaseId}.${field}`);
    }
  }
  return found;
}

function warnDeprecatedFields(config: DeclaredBoard): void {
  if (warnedBoards.has(config.id)) return;
  const found = deprecatedFields(config);
  const ignored = ignoredFields(config);
  if (found.length === 0 && ignored.length === 0) return;
  warnedBoards.add(config.id);
  const warnings: string[] = [];
  if (found.length > 0) {
    warnings.push(
      `uses deprecated fields: ${found.join(', ')}. They still work but will be removed in a future release.`,
    );
  }
  if (ignored.length > 0) {
    warnings.push(`declares ${ignored.join(', ')}, which are ignored; use runner.skill to start a phase's run.`);
  }
  console.warn(`[Mastra Factory] Board "${config.id}" ${warnings.join(' It also ')}`);
}

/** Marks a board an app declared with the deprecated `defineBoard()`; a copy does not carry it. */
const DEFINED_BOARD = Symbol('DefinedBoard');

/**
 * Declares a board in code.
 *
 * @deprecated Write the board's definition into projects with `factory.upsertBoard()`, or manage
 * it through the boards API
 * (`/web/factory/projects/:id/boards`, README "Stored boards"); removal is tracked in
 * mastra-ai/mastra#28920. A board defined here still works: each project stores it once and is
 * served from its row, with the code behaviour it declares.
 */
export function defineBoard<
  const BoardId extends string,
  const Phases extends Record<string, BoardPhaseDefinition<keyof Phases & string>>,
>(config: BoardConfig<BoardId, Phases>): BoardDefinition<BoardId, keyof Phases & string, IconAppearance> {
  return buildBoard(config, true);
}

/** Whether an app declared the board with the deprecated `defineBoard()`. */
export function isDefinedBoard(board: object): boolean {
  return DEFINED_BOARD in board;
}

/** A board declaration as `defineBoard()` takes it, with any phase keys. */
export type AnyBoardConfig = BoardConfig<string, Record<string, BoardPhaseDefinition<string, StoredIcon>>, StoredIcon>;

/** The declaration a board was built from, so a stored definition can reuse its code behaviour. */
const BOARD_DECLARATION = Symbol('BoardDeclaration');

/** On a board built from a stored definition, the code board that gave it its behaviour. */
const CODE_BOARD = Symbol('CodeBoard');

/** The declaration a board was built from; undefined for an object that was not built as a board. */
export function declarationOf(board: object): AnyBoardConfig | undefined {
  return (board as { [BOARD_DECLARATION]?: AnyBoardConfig })[BOARD_DECLARATION];
}

/** The code board a board takes its behaviour from: itself unless it was built from a stored definition. */
export function codeBoardOf<Board extends object>(board: Board): Board {
  return (board as { [CODE_BOARD]?: Board })[CODE_BOARD] ?? board;
}

/**
 * Validates and resolves a board declaration. Factory's own boards use this directly. A board
 * built from a stored definition names the code board whose behaviour it carries.
 */
export function compileBoardDefinition<
  const BoardId extends string,
  const Phases extends Record<string, BoardPhaseDefinition<keyof Phases & string, Icon>>,
  Icon extends StoredIcon = IconAppearance,
>(
  config: BoardConfig<BoardId, Phases, Icon>,
  codeBoard?: object,
): BoardDefinition<BoardId, keyof Phases & string, Icon> {
  return buildBoard(config, false, codeBoard);
}

function buildBoard<
  const BoardId extends string,
  const Phases extends Record<string, BoardPhaseDefinition<keyof Phases & string, Icon>>,
  Icon extends StoredIcon,
>(
  config: BoardConfig<BoardId, Phases, Icon>,
  defined: boolean,
  codeBoard?: object,
): BoardDefinition<BoardId, keyof Phases & string, Icon> {
  type PhaseId = keyof Phases & string;
  validateBoardIdentifier(config.id, 'Board id');
  const boardName = resolveName(config.name, config.title, `Board "${config.id}"`);
  const boardDescription = optionalText(config.description, `Board "${config.id}" description`, MAX_DESCRIPTION_LENGTH);
  const boardIcon = resolveIcon(config.icon, `Board "${config.id}" icon`);
  if (config.transitionPolicy !== undefined && typeof config.transitionPolicy !== 'function') {
    throw new BoardDefinitionError('Board transitionPolicy must be a function.');
  }
  const tools = validateToolRules(config.tools);
  const events = validateEventRules(config.events);
  const phaseIds = new Set(Object.keys(config.phases));
  if (phaseIds.size === 0) throw new BoardDefinitionError('A board must define at least one phase.');
  if (!phaseIds.has(config.initialPhase)) {
    throw new BoardDefinitionError(`Initial phase "${config.initialPhase}" is not defined.`);
  }
  for (const [phaseId, phase] of Object.entries(config.phases)) {
    validateBoardIdentifier(phaseId, 'Phase id');
    validatePhaseSemantics(phaseId, phase);
  }
  if (config.phases[config.initialPhase]!.kind !== 'resting') {
    throw new BoardDefinitionError(`Initial phase "${config.initialPhase}" must be a resting phase.`);
  }
  warnDeprecatedFields(config);
  if ('sourceClosed' in config && config.sourceClosed !== undefined) {
    throw new BoardDefinitionError(
      "Board sourceClosed was removed: the project's intake routes move a card when its source closes. " +
        'Add a route on work_item.closed to the board instead.',
    );
  }

  const transitions = Object.fromEntries(
    Object.entries(config.phases).map(([phaseId, phase]) => {
      if (phase.nextPhases !== undefined && !Array.isArray(phase.nextPhases)) {
        throw new BoardDefinitionError(`Phase "${phaseId}" nextPhases must be a list of phases.`);
      }
      const targets: BoardTransition<string>[] = [];
      // A deprecated `outcomes` map still names moves the board allows; a list of outcomes adds none.
      for (const to of [
        ...(phase.next !== undefined ? [phase.next] : []),
        ...(phase.outcomes !== undefined && !Array.isArray(phase.outcomes)
          ? Object.values(phase.outcomes as Readonly<Record<string, string>>)
          : []),
        ...(phase.nextPhases ?? []),
      ]) {
        if (!targets.some(target => target.to === to)) targets.push(Object.freeze({ outcome: null, to }));
      }
      for (const { to } of targets) {
        if (!phaseIds.has(to)) {
          throw new BoardDefinitionError(`Phase "${phaseId}" targets undefined phase "${to}".`);
        }
      }
      return [phaseId, Object.freeze(targets)];
    }),
  ) as Record<PhaseId, readonly BoardTransition<PhaseId>[]>;

  const resolvedPhases = Object.fromEntries(
    Object.entries(config.phases).map(([phaseId, phase]) => {
      const label = `Phase "${phaseId}"`;
      const nextPhases = Object.freeze([
        ...new Set([...(phase.nextPhases ?? []), ...transitions[phaseId as PhaseId]!.map(({ to }) => to)]),
      ]);
      const runner = phase.kind === 'working' ? resolveRunner(phaseId, phase) : undefined;
      const working = phase.kind === 'working' ? phase : undefined;
      if (working?.autoStart !== undefined && typeof working.autoStart !== 'boolean') {
        throw new BoardDefinitionError(`${label} autoStart must be a boolean.`);
      }
      const autoStartWhen = ruleGroup(working?.autoStartWhen, `${label} autoStartWhen`);
      if (autoStartWhen && working?.autoStart !== true) {
        throw new BoardDefinitionError(`${label} autoStartWhen needs autoStart.`);
      }
      const declaredExit = resolveExitTool(phaseId, working?.exitTool);
      if (declaredExit && nextPhases.length === 0) {
        throw new BoardDefinitionError(`${label} exit tool needs a next phase to move the card to.`);
      }
      const resumeOnChild = phase.kind === 'resting' ? phase.resumeOnChild : undefined;
      if (
        resumeOnChild !== undefined &&
        (!nextPhases.includes(resumeOnChild) || config.phases[resumeOnChild as PhaseId]?.kind !== 'working')
      ) {
        throw new BoardDefinitionError(
          `${label} resumeOnChild "${String(resumeOnChild)}" must be a working phase in its nextPhases.`,
        );
      }
      const outcomes = resolveOutcomes(phaseId, phase, nextPhases);
      let exitTool: ResolvedExitTool;
      if (declaredExit) {
        const declaredOutcomes = outcomes ?? nextPhases.filter(to => to !== phaseId).map(to => ({ key: to, to }));
        const keys = declaredOutcomes.map(({ key }) => key);
        for (const field of ['approved', 'refused'] as const) {
          const key = declaredExit[field];
          if (key !== undefined && !keys.includes(key)) {
            throw new BoardDefinitionError(
              `${label} exitTool.${field} "${key}" is not one of its outcomes (${keys.join(', ') || 'none'}).`,
            );
          }
        }
        if (declaredExit.approved !== undefined && declaredExit.approved === declaredExit.refused) {
          throw new BoardDefinitionError(
            `${label} exitTool reports "${declaredExit.approved}" both when approved and when refused; a refusal needs its own outcome, or none.`,
          );
        }
        exitTool = Object.freeze({ ...declaredExit });
      }
      const tools = resolvePhaseTools(label, working?.tools);
      const name = resolveName(phase.name, phase.title, label);
      const description = optionalText(phase.description, `${label} description`, MAX_DESCRIPTION_LENGTH);
      const icon = resolveIcon(phase.icon, `${label} icon`);
      return [
        phaseId,
        Object.freeze({
          name,
          title: name,
          ...(description !== undefined ? { description } : {}),
          ...(icon ? { icon } : {}),
          kind: phase.kind,
          nextPhases,
          ...(phase.next !== undefined ? { next: phase.next } : {}),
          ...(runner ? { runner, role: runner.context } : {}),
          ...(working?.autoStart ? { autoStart: true } : {}),
          ...(autoStartWhen ? { autoStartWhen } : {}),
          ...(resumeOnChild !== undefined ? { resumeOnChild } : {}),
          ...(exitTool ? { exitTool } : {}),
          ...(tools ? { tools } : {}),
          ...(outcomes ? { outcomes } : {}),
        }),
      ];
    }),
  ) as Record<PhaseId, BoardPhase<PhaseId, Icon>>;
  const phases = Object.freeze(resolvedPhases) as Readonly<Record<PhaseId, BoardPhase<PhaseId, Icon>>>;

  const kinds = new Map<string, BoardPhaseKind>();
  const contexts = new Map<string, string>();
  const phaseByContext = new Map<string, PhaseId>();
  for (const [phaseId, phase] of Object.entries(phases) as [PhaseId, BoardPhase<PhaseId>][]) {
    kinds.set(phaseId, phase.kind);
    if (phase.kind !== 'working') continue;
    contexts.set(phaseId, phase.runner.context);
    if (!phaseByContext.has(phase.runner.context)) phaseByContext.set(phase.runner.context, phaseId);
  }

  const board = {
    id: config.id,
    name: boardName,
    title: boardName,
    ...(boardDescription !== undefined ? { description: boardDescription } : {}),
    ...(boardIcon ? { icon: boardIcon } : {}),
    initialPhase: config.initialPhase,
    phases,
    transitions: Object.freeze(transitions),
    tools,
    events,
    ...(config.transitionPolicy ? { transitionPolicy: config.transitionPolicy } : {}),
    allowsTransition(from: PhaseId, to: PhaseId) {
      if (!kinds.has(from) || !kinds.has(to)) return false;
      return from === to || transitions[from]?.some(transition => transition.to === to) === true;
    },
    phaseKind: (phase: string) => kinds.get(phase),
    isWorking: (phase: string) => kinds.get(phase) === 'working',
    isTerminal: (phase: string) => kinds.get(phase) === 'terminal',
    contextForPhase: (phase: string) => contexts.get(phase),
    phaseForContext: (context: string) => phaseByContext.get(context),
    startsAutomatically: (phase: string, facts?: RuleFacts) => {
      const definition = phases[phase as PhaseId] as BoardPhase<PhaseId> | undefined;
      if (definition?.kind !== 'working' || definition.autoStart !== true) return false;
      if (!definition.autoStartWhen) return true;
      return facts !== undefined && evaluateRuleGroup(definition.autoStartWhen, facts);
    },
  };
  if (defined) Object.defineProperty(board, DEFINED_BOARD, { value: true });
  Object.defineProperty(board, BOARD_DECLARATION, { value: config });
  if (codeBoard) Object.defineProperty(board, CODE_BOARD, { value: codeBoardOf(codeBoard) });
  return Object.freeze(board);
}
