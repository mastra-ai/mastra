// Browser-safe: part of @internal/factory-contract, which Factory's server and UIs share.
import { storedIconFormatSchema } from '@internal/icons';
import { z } from 'zod';

import { INTAKE_ROUTE_RULE_FIELDS, ROUTE_EVENTS } from '../boards/board-events.js';
import { MODEL_THINKING_LEVELS } from '../model-packs.js';
import { cardRuleGroupSchema, ruleGroupSchema } from '../rules/rule-group.js';

/** The tool that opens a pull or merge request. */
export const CREATE_CHANGE_REQUEST_TOOL = 'source_control_create_change_request';

/**
 * Opens the session branch's change request, or comments on the open one with what changed: Work's Building
 * phase ends with it, so a build that answers review feedback hands off the same way as the first.
 */
export const HAND_OFF_CHANGE_REQUEST_TOOL = 'source_control_hand_off_change_request';

/** The longest tool id: model providers refuse tool names past 64 characters. */
export const MAX_TOOL_ID_LENGTH = 64;

/**
 * The session tools a phase grants, by id. Once a phase of a board grants a tool, a session may
 * call it only from a card in a phase that grants it; a tool no phase grants stays open to every phase.
 */
export const phaseToolsSchema = z
  .array(
    z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/, 'A tool id uses letters, digits, `_` and `-`.')
      .max(MAX_TOOL_ID_LENGTH, `A tool id is at most ${MAX_TOOL_ID_LENGTH} characters.`),
  )
  .refine(tools => new Set(tools).size === tools.length, 'A phase grants each tool once.');

const thinkingLevelSchema = z.enum(MODEL_THINKING_LEVELS);

/** A phase's `runner.model` as the server sends it; `phaseModelSchema` checks it on write. */
const wirePhaseModelSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('pack'), packId: z.string() }),
  z.object({ kind: z.literal('model'), modelId: z.string(), thinkingLevel: thinkingLevelSchema }),
]);

const storedRunnerSchema = z
  .object({
    /** The agent that runs the phase; omitted means Factory's code agent. */
    agentId: z.string().optional(),
    /** The pack or model the code agent runs the phase on; omitted means the default pack. */
    model: wirePhaseModelSchema.optional(),
    skill: z.string().optional(),
    context: z.string().optional(),
    instructions: z.string().optional(),
    goal: z.object({ objective: z.string(), maxRuns: z.number().optional() }).strict().optional(),
  })
  .strict();

const storedExitToolSchema = z
  .object({
    id: z.string(),
    autoApprove: z.boolean().optional(),
    autoApproveWhen: cardRuleGroupSchema.optional(),
    /** The outcome the phase reports when the tool's call is approved: it ran and did not refuse. */
    approved: z.string().optional(),
    /**
     * The outcome the phase reports when the tool's call is refused, by the person or rule answering
     * it or by the tool itself. Absent: a refusal keeps the card in the phase and the agent goes on.
     */
    refused: z.string().optional(),
  })
  .strict();

export const storedPhaseInputSchema = z
  .object({
    key: z.string(),
    name: z.string(),
    description: z.string().nullish(),
    kind: z.enum(['resting', 'working', 'terminal']),
    runner: storedRunnerSchema.nullish(),
    nextPhases: z.array(z.string()).nullish(),
    autoStart: z.boolean().optional(),
    autoStartWhen: cardRuleGroupSchema.nullish(),
    /** On a resting phase, the working phase a card goes back to when one of its child cards finishes. */
    resumeOnChild: z.string().nullish(),
    exitTool: storedExitToolSchema.nullish(),
    tools: phaseToolsSchema.nullish(),
    outcomes: z.array(z.object({ key: z.string(), label: z.string(), to: z.string() }).strict()).nullish(),
    /**
     * The phase's icon and hue; unset draws the default for its kind, and a replace that leaves it out
     * keeps the stored one. Only the format is checked.
     */
    icon: storedIconFormatSchema.nullish(),
  })
  .strict();

export function storedBoardFields() {
  return {
    name: z.string(),
    description: z.string().nullish(),
    /**
     * The board's icon and hue; unset draws the default board icon, and a replace that leaves it out
     * keeps the stored one. Only the format is checked.
     */
    icon: storedIconFormatSchema.nullish(),
    phases: z.array(storedPhaseInputSchema).min(1, 'A board must define at least one phase.'),
  };
}

/**
 * A board's editable fields without its key, the shape of a replace. Only the shape: the board
 * rules run once the key is known, through {@link storedBoardInputSchema}.
 */
export const storedBoardDefinitionSchema = z.object(storedBoardFields()).strict();

/** An agent a board phase can name in `runner.agentId`. */
export const boardAgentSchema = z.object({
  id: z.string(),
  /** What a UI calls the agent; without one it shows the id. */
  name: z.string().optional(),
});
export type BoardAgent = z.infer<typeof boardAgentSchema>;

/** A model pack a board phase can name in `runner.model`, with its models in fallback order. */
export const boardModelPackSchema = z.object({
  id: z.string(),
  name: z.string(),
  models: z.array(z.object({ modelId: z.string(), thinkingLevel: thinkingLevelSchema })),
});
export type BoardModelPack = z.infer<typeof boardModelPackSchema>;

/** The boards a project has installed, as `GET /boards` lists them. */
export const boardCatalogResponseSchema = z.object({
  boards: z.array(
    z.object({
      id: z.string(),
      /** Absent from servers older than the phase fields. */
      name: z.string().optional(),
      /** @deprecated Use `name`. */
      title: z.string(),
      description: z.string().optional(),
      /** The board's icon and hue; absent when unset and from servers older than icons. */
      icon: storedIconFormatSchema.optional(),
      /** Where the board came from: Factory's built-ins, the app's code, or created through the API. */
      source: z.enum(['builtin', 'app', 'stored']).optional(),
      /** True for every board; only the retired Review board was read-only. */
      editable: z.boolean().optional(),
      /** Problems with the board, such as a runner skill that does not exist. */
      problems: z.array(z.string()).optional(),
      initialPhase: z.string(),
      phases: z.array(
        z.object({
          id: z.string(),
          name: z.string().optional(),
          /** @deprecated Use `name`. */
          title: z.string(),
          description: z.string().optional(),
          kind: z.enum(['resting', 'working', 'terminal']),
          /** The phase's icon and hue; absent when unset and from servers older than icons. */
          icon: storedIconFormatSchema.optional(),
          nextPhases: z.array(z.string()).optional(),
          /** The session context a working phase runs in. */
          context: z.string().optional(),
          /** @deprecated Use `context`. */
          role: z.string().optional(),
          /** The agent that runs the phase (`runner.agentId`); `code-agent` unless it names one of the project's. */
          agentId: z.string().optional(),
          /** The pack or model the code agent runs the phase on (`runner.model`); absent on the default pack. */
          model: wirePhaseModelSchema.optional(),
          /** The skill the phase's runner starts when a card enters it (`runner.skill`). */
          skill: z.string().optional(),
          /** The objective the phase's runs pursue as a goal (`runner.goal`). */
          goal: z.object({ objective: z.string(), maxRuns: z.number().optional() }).optional(),
          autoStart: z.boolean().optional(),
          /** Cards the phase starts on its own for; absent means every card. */
          autoStartWhen: cardRuleGroupSchema.optional(),
          /** On a resting phase, the working phase a card goes back to when one of its child cards finishes. */
          resumeOnChild: z.string().optional(),
          exitTool: z
            .object({
              id: z.string(),
              autoApprove: z.boolean(),
              /** Cards the exit tool is approved for; absent means every card. */
              autoApproveWhen: cardRuleGroupSchema.optional(),
              /** The outcome an approved call reports. */
              approved: z.string().optional(),
              /** The outcome a refused call reports; absent keeps the card in the phase. */
              refused: z.string().optional(),
            })
            .optional(),
          /** The session tools, by id, the phase grants the session working the card there. */
          tools: z.array(z.string()).optional(),
          /** The outcomes the phase's session may report; one per next phase when the board lists none. */
          outcomes: z.array(z.object({ key: z.string(), label: z.string(), to: z.string() })).optional(),
          transitions: z.array(z.object({ outcome: z.string().nullable(), to: z.string() })),
        }),
      ),
    }),
  ),
  /** Stored boards that could not be loaded or that a code board serves in their place, and why. */
  problems: z.array(z.string()).optional(),
  /**
   * The agents a phase of this project may name. The first is the default, Factory's code agent,
   * which runs a phase that names none; the project's own follow, run by the host that serves its
   * boards. Absent from servers older than phase agents.
   */
  agents: z.array(boardAgentSchema).optional(),
  /**
   * The model packs a phase of this project may name: the packs its work-item runs route on.
   * Empty where those runs route on each person's own packs; a phase then names no pack or model.
   * Absent from a host that serves no phase models and from servers older than them.
   */
  modelPacks: z.array(boardModelPackSchema).optional(),
  /** The pack a phase that names none runs on. Sent with `modelPacks`; null when none is the default. */
  defaultModelPackId: z.string().nullable().optional(),
});
export type BoardCatalogResponse = z.infer<typeof boardCatalogResponseSchema>;
export type InstalledBoardInfo = BoardCatalogResponse['boards'][number];
export type InstalledPhaseInfo = InstalledBoardInfo['phases'][number];

export const storedBoardResponseSchema = z.object({
  board: z.object({
    key: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    /** Absent from servers older than icons. */
    icon: storedIconFormatSchema.nullish(),
    /** In order; the first phase is where cards start. */
    phases: z.array(storedPhaseInputSchema),
    /**
     * Send it back as `expectedRevision` when editing or resetting. Null for the legacy Review
     * board, which is read-only and not stored.
     */
    revision: z.number().int().nullable(),
    source: z.enum(['builtin', 'app', 'stored']),
    /**
     * True for every board: the boards the project created, the built-in Work board and app boards,
     * whose code behaviour stays attached. Only the retired Review board was read-only.
     */
    editable: z.boolean(),
    /**
     * For a built-in or app board, what its code behaviour holds fixed on each code phase: the
     * phase stays with its kind and the moves code makes from it stay in nextPhases. Null for
     * stored boards.
     */
    codeBehaviour: z
      .record(z.string(), z.object({ requiredNextPhases: z.array(z.string()) }))
      .nullable()
      .optional(),
    /** Problems that do not stop the board from loading, such as a review skill outside the review context. */
    problems: z.array(z.string()),
  }),
  /** Whether the caller may edit or reset this board: organization admins, or anyone with auth disabled. */
  canEdit: z.boolean().optional(),
});
export type StoredBoardResponse = z.infer<typeof storedBoardResponseSchema>;
/** A board's definition; send the `revision` you read so a concurrent edit is not overwritten. */
export const replaceBoardBodySchema = storedBoardDefinitionSchema.extend({ expectedRevision: z.number().int().min(1) });
export type ReplaceBoardBody = z.input<typeof replaceBoardBodySchema>;

export const intakeRouteSchema = z.object({
  id: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  /** 0 is evaluated first. */
  position: z.number().int(),
  when: ruleGroupSchema(INTAKE_ROUTE_RULE_FIELDS).nullable(),
  target: z.object({
    boardKey: z.string(),
    phaseKey: z.string().nullable(),
    moveToBoardKey: z.string().nullable(),
  }),
  on: z.array(z.enum(ROUTE_EVENTS)),
  /**
   * True on a route stored by 0.28 naming `pull_request.opened`: there it only moves a card, and
   * files no pull request, through every edit. Add a route to file pull requests.
   */
  pullRequestOpenedMovesOnly: z.literal(true).optional(),
  /** Send it back as `expectedRevision` when editing or deleting. */
  revision: z.number().int(),
  createdBy: z.string(),
  createdAt: z.string(),
  updatedBy: z.string(),
  updatedAt: z.string(),
  /** Why the route's target can't take cards right now, such as a deleted board; such a route is skipped. */
  problems: z.array(z.string()),
});
export const intakeRouteResponseSchema = z.object({ intakeRoute: intakeRouteSchema });
export type IntakeRouteResponse = z.infer<typeof intakeRouteResponseSchema>;
export const intakeRouteListResponseSchema = z.object({
  intakeRoutes: z.array(intakeRouteSchema),
  /** Whether the caller may add, edit, reorder, or delete routes. */
  canEdit: z.boolean(),
});
export type IntakeRouteListResponse = z.infer<typeof intakeRouteListResponseSchema>;
export type IntakeRouteInfo = IntakeRouteListResponse['intakeRoutes'][number];
