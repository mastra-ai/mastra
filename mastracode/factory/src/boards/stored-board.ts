import { storedBoardFields, storedPhaseInputSchema, storedBoardDefinitionSchema } from '@internal/factory-contract';

import type { StoredIcon } from '@internal/icons';
import { z } from 'zod';
import type { StoredBoardInput, StoredPhaseInput } from '../storage/domains/boards/base.js';
import {
  BoardDefinitionError,
  compileBoardDefinition,
  declarationOf,
  FACTORY_AGENT_ID,
  RETIRED_PHASE_TOOLS,
} from './define-board.js';
import type { AnyBoardConfig, BoardPhase, BoardPhaseDefinition } from './define-board.js';
import type { InstalledBoard } from './registry.js';

// Defined in @internal/factory-contract now; `@mastra/factory/boards/stored-board` keeps offering them.
export { storedBoardDefinitionSchema, storedPhaseInputSchema };

/**
 * A board as the API accepts it. Beyond the shape, it holds every rule `defineBoard()` enforces
 * (identifiers, lengths, phase kinds, runners, exit tools, conditions, targets), reported with
 * the same messages.
 */
export const storedBoardInputSchema = z
  .object({ key: z.string(), ...storedBoardFields() })
  .strict()
  .superRefine((input, context) => {
    try {
      compileStoredBoard(input);
    } catch (error) {
      if (!(error instanceof BoardDefinitionError)) throw error;
      context.addIssue({ code: 'custom', message: error.message });
    }
  });

/** Phases a stored phase may move to: unset on a resting or working phase means every other phase. */
export function storedNextPhases(phase: StoredPhaseInput, phases: readonly StoredPhaseInput[]): string[] {
  if (phase.nextPhases != null) return phase.nextPhases;
  if (phase.kind === 'terminal') return [];
  return phases.filter(other => other.key !== phase.key).map(other => other.key);
}

/**
 * Compiles a stored board through the same validator as `defineBoard()`. Its first phase is where
 * cards start.
 *
 * With `code`, the board is a project's edit of that code board: its phases come from the stored
 * definition and the board-level behaviour from the code declaration (`tools`, `events`,
 * `transitionPolicy`). An edit that behaviour can't honour
 * ({@link codeBehaviourConflicts}) is refused.
 */
export function compileStoredBoard(board: StoredBoardInput, code?: InstalledBoard): InstalledBoard {
  if (!code) return compileBoardDefinition(storedBoardConfig(board));
  const conflicts = codeBehaviourConflicts(board, code);
  if (conflicts.length > 0) throw new BoardDefinitionError(conflicts.join(' '));
  const declaration = codeDeclaration(code);
  return compileBoardDefinition(
    storedBoardConfig(board, {
      tools: declaration.tools,
      events: declaration.events,
      transitionPolicy: declaration.transitionPolicy,
    }),
    code,
  );
}

/** A board served from a stored row, and what of its code board's behaviour it runs without. */
interface MergedStoredBoard {
  board: InstalledBoard;
  /** One per piece of code behaviour the row can't run with; empty when it runs with all of it. */
  problems: string[];
}

/**
 * Serves a stored row of a code board's key with the code behaviour that still fits it. Unlike
 * {@link compileStoredBoard}, nothing is refused: a row that fell out of step with its code (an
 * edit from before a release added a phase or a code move, a row older than editable code boards)
 * still runs as stored.
 *
 * - The board's `tools` always attach: they hold the exit-tool approval that keeps anyone but a
 *   person from moving a card past an unapproved exit tool. If the row lacks a code phase, the
 *   moves they make to it are refused, and that is reported.
 * - The board's `events` and `transitionPolicy` attach only when the row has every code phase,
 *   since their handlers may move cards to any of them.
 * - A move code makes that the row's `nextPhases` don't allow is reported; code making it is refused.
 * - If the board still fails to compile with that behaviour, it runs without any.
 *
 * The result links to `code` as its code board either way. Throws only when the row itself is
 * invalid.
 */
export function mergeCodeBehaviour(row: StoredBoardInput, code: InstalledBoard): MergedStoredBoard {
  const declaration = codeDeclaration(code);
  const stored = new Map(row.phases.map(phase => [phase.key, phase]));
  const problems: string[] = [];
  for (const [key, phase] of Object.entries(code.phases) as [string, BoardPhase<string>][]) {
    const edited = stored.get(key);
    if (!edited || edited.kind !== phase.kind) continue;
    // A move code makes that the row doesn't allow is refused when code makes it.
    const allowed = storedNextPhases(edited, row.phases);
    for (const target of phase.nextPhases) {
      if (stored.has(target) && !allowed.includes(target)) {
        problems.push(
          `Board "${row.key}" doesn't let phase "${key}" move cards to "${target}", so Factory's code can't make that move.`,
        );
      }
    }
  }

  const board: BoardBehaviour = {};
  const missing = Object.keys(code.phases).filter(key => !stored.has(key));
  const unfit = missing.length > 0 ? missingPhases(missing) : undefined;
  const tools = Object.keys(declaration.tools ?? {});
  if (tools.length > 0) {
    board.tools = declaration.tools;
    if (unfit) {
      problems.push(
        `Board "${row.key}" keeps its code tool rules (${tools.join(', ')}), but can't move cards where they lead: ${unfit}`,
      );
    }
  }
  const events = Object.keys(declaration.events ?? {});
  if (events.length > 0) {
    if (unfit) problems.push(`Board "${row.key}" runs without its code event rules (${events.join(', ')}): ${unfit}`);
    else board.events = declaration.events;
  }
  if (declaration.transitionPolicy) {
    if (unfit) problems.push(`Board "${row.key}" runs without its code transition policy: ${unfit}`);
    else board.transitionPolicy = declaration.transitionPolicy;
  }

  try {
    return { board: compileBoardDefinition(storedBoardConfig(row, board), code), problems };
  } catch (error) {
    if (!(error instanceof BoardDefinitionError)) throw error;
    return {
      board: compileBoardDefinition(storedBoardConfig(row), code),
      problems: [...problems, `Board "${row.key}" runs without its code behaviour: ${error.message}`],
    };
  }
}

function missingPhases(keys: string[]): string {
  return keys.length === 1
    ? `phase "${keys[0]}" isn't stored.`
    : `phases ${keys.map(key => `"${key}"`).join(', ')} aren't stored.`;
}

/** The code behaviour a stored board runs with. */
interface BoardBehaviour {
  tools?: AnyBoardConfig['tools'];
  events?: AnyBoardConfig['events'];
  transitionPolicy?: AnyBoardConfig['transitionPolicy'];
}

function codeDeclaration(code: InstalledBoard): AnyBoardConfig {
  return declarationOf(code) ?? code;
}

/** The board config a stored definition declares, with the given code behaviour. */
function storedBoardConfig(board: StoredBoardInput, behaviour?: BoardBehaviour): AnyBoardConfig {
  const [initial] = board.phases;
  if (!initial) throw new BoardDefinitionError('A board must define at least one phase.');
  const phases: Record<string, BoardPhaseDefinition<string, StoredIcon>> = {};
  for (const phase of board.phases) {
    if (Object.hasOwn(phases, phase.key)) {
      throw new BoardDefinitionError(`Board "${board.key}" declares phase "${phase.key}" more than once.`);
    }
    const runner = phase.runner ? withoutUndefined(phase.runner) : undefined;
    const exitTool = phase.exitTool ? withoutUndefined(phase.exitTool) : undefined;
    phases[phase.key] = withoutUndefined({
      name: phase.name,
      description: phase.description ?? undefined,
      icon: phase.icon ?? undefined,
      kind: phase.kind,
      nextPhases: storedNextPhases(phase, board.phases),
      runner,
      autoStart: phase.autoStart ? true : undefined,
      autoStartWhen: phase.autoStartWhen ?? undefined,
      exitTool,
      tools: grantedTools(phase.tools),
      outcomes: phase.outcomes?.length ? phase.outcomes : undefined,
    }) as BoardPhaseDefinition<string, StoredIcon>;
  }
  return {
    id: board.key,
    name: board.name,
    ...(board.description != null ? { description: board.description } : {}),
    ...(board.icon ? { icon: board.icon } : {}),
    initialPhase: initial.key,
    phases,
    ...(behaviour?.tools ? { tools: behaviour.tools } : {}),
    ...(behaviour?.events ? { events: behaviour.events } : {}),
    ...(behaviour?.transitionPolicy ? { transitionPolicy: behaviour.transitionPolicy } : {}),
  };
}

/** What a code board's behaviour holds fixed on each of its phases; the rest of the phase is editable. */
interface CodePhaseBehaviour {
  /** Phases code moves cards to from it; they stay in its nextPhases. */
  requiredNextPhases: string[];
}

/** The per-phase locks `codeBehaviourConflicts` enforces, for clients that show them. */
export function codeBehaviourOf(code: InstalledBoard): Record<string, CodePhaseBehaviour> {
  return Object.fromEntries(
    (Object.entries(code.phases) as [string, BoardPhase<string>][]).map(([key, phase]) => [
      key,
      { requiredNextPhases: [...phase.nextPhases] },
    ]),
  );
}

/**
 * Why a stored definition of a code board's key can't run with that board's code behaviour, one
 * reason per locked change; empty when it can. Code (tool and event rules,
 * integrations) names the board's phases, its first phase, each phase's kind and the moves it
 * makes between phases, so those stay as code declares them. Names, descriptions, runners, exit
 * tools, phase tools, added moves, start and approval conditions and new phases are free.
 */
export function codeBehaviourConflicts(board: StoredBoardInput, code: InstalledBoard): string[] {
  const stored = new Map(board.phases.map(phase => [phase.key, phase]));
  const conflicts: string[] = [];
  if (board.phases[0]?.key !== code.initialPhase) {
    conflicts.push(`Cards on board "${code.id}" start in "${code.initialPhase}"; keep it the first phase.`);
  }
  for (const [key, phase] of Object.entries(code.phases) as [string, BoardPhase<string>][]) {
    const edited = stored.get(key);
    const label = `Phase "${key}"`;
    if (!edited) {
      conflicts.push(`${label} has code behaviour on board "${code.id}"; it can't be removed.`);
      continue;
    }
    if (edited.kind !== phase.kind) {
      conflicts.push(`${label} must stay ${phase.kind}; its code behaviour depends on it.`);
      continue;
    }
    const nextPhases = storedNextPhases(edited, board.phases);
    for (const target of phase.nextPhases) {
      if (nextPhases.includes(target)) continue;
      conflicts.push(`${label}: Factory's code moves cards from it to "${target}"; keep it in nextPhases.`);
    }
  }
  return conflicts;
}

/**
 * Whether a stored board and a valid definition describe the same board once unset fields and
 * defaults are resolved. A stored board that doesn't compile differs, so a valid one can replace it.
 */
export function sameBoardDefinition(stored: StoredBoardInput, definition: StoredBoardInput): boolean {
  let compiled: InstalledBoard;
  try {
    compiled = compileStoredBoard(stored);
  } catch (error) {
    if (error instanceof BoardDefinitionError) return false;
    throw error;
  }
  return (
    canonicalJson(boardDefinitionOf(compiled)) === canonicalJson(boardDefinitionOf(compileStoredBoard(definition)))
  );
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * A board's storable definition, in the shape the boards API reads and writes. The initial phase
 * comes first and every phase's resolved `nextPhases` is written out.
 */
export function boardDefinitionOf(board: InstalledBoard): StoredBoardInput {
  const order = [board.initialPhase, ...Object.keys(board.phases).filter(key => key !== board.initialPhase)];
  return {
    key: board.id,
    name: board.name,
    ...(board.description !== undefined ? { description: board.description } : {}),
    ...(board.icon ? { icon: { ...board.icon } } : {}),
    phases: order.map(key => storedPhase(key, board.phases[key]!)),
  };
}

/** The icon fields of a board, stored or sent: the board's own, and each phase's. */
interface IconFields<Phase extends { key: string; icon?: StoredIcon | null }> {
  icon?: StoredIcon | null;
  phases: Phase[];
}

/**
 * A replace's definition with every icon it leaves out taken from the stored board, matching phases by key:
 * only `null` clears an icon. A client from before icons leaves them all out, and its edit must not erase them.
 */
export function withStoredIcons<
  Phase extends { key: string; icon?: StoredIcon | null },
  Board extends IconFields<Phase>,
>(definition: Board, stored: IconFields<{ key: string; icon?: StoredIcon | null }>): Board {
  const storedIcons = new Map(stored.phases.map(phase => [phase.key, phase.icon ?? null]));
  return {
    ...definition,
    icon: definition.icon === undefined ? (stored.icon ?? null) : definition.icon,
    phases: definition.phases.map(phase =>
      phase.icon === undefined ? { ...phase, icon: storedIcons.get(phase.key) ?? null } : phase,
    ),
  };
}

/** `board` as it is stored: with the default agent implicit, the form {@link boardDefinitionOf} gives. */
export function withImplicitDefaultAgent(board: StoredBoardInput): StoredBoardInput {
  return {
    ...board,
    phases: board.phases.map(phase =>
      phase.runner
        ? { ...phase, runner: withoutUndefined({ ...phase.runner, agentId: implicitDefault(phase.runner.agentId) }) }
        : phase,
    ),
  };
}

/** The default agent stays implicit, so boards that never named one read back unchanged. */
function implicitDefault(agentId: string | undefined): string | undefined {
  return agentId === FACTORY_AGENT_ID ? undefined : agentId;
}

function storedPhase(key: string, phase: BoardPhase<string>): StoredPhaseInput {
  return withoutUndefined({
    key,
    name: phase.name,
    description: phase.description,
    icon: phase.icon ? { ...phase.icon } : undefined,
    kind: phase.kind,
    nextPhases: [...phase.nextPhases],
    ...(phase.kind === 'working'
      ? {
          runner: withoutUndefined({
            agentId: implicitDefault(phase.runner.agentId),
            model: phase.runner.model ? { ...phase.runner.model } : undefined,
            skill: phase.runner.skill,
            context: phase.runner.context,
            instructions: phase.runner.instructions,
            goal: phase.runner.goal ? { ...phase.runner.goal } : undefined,
          }),
          autoStart: phase.autoStart ? true : undefined,
          autoStartWhen: phase.autoStartWhen,
          exitTool: phase.exitTool
            ? withoutUndefined({
                id: phase.exitTool.id,
                autoApprove: phase.exitTool.autoApprove,
                autoApproveWhen: phase.exitTool.autoApproveWhen,
                approved: phase.exitTool.approved,
                refused: phase.exitTool.refused,
              })
            : undefined,
          tools: phase.tools ? [...phase.tools] : undefined,
          outcomes: phase.outcomes?.map(outcome => ({ ...outcome })),
        }
      : {}),
  });
}

/**
 * A stored phase's tools without the retired review tools, once each, or undefined when none remain,
 * so a row that still names them compiles before the migrations rewrite it.
 */
export function grantedTools(tools: readonly string[] | null | undefined): string[] | undefined {
  const granted = tools ? [...new Set(tools.filter(tool => !RETIRED_PHASE_TOOLS.has(tool)))] : undefined;
  return granted?.length ? granted : undefined;
}

function withoutUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}
