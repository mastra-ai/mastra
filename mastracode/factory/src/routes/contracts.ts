import type {
  BoardPhasesFilter,
  BoardPhasesResponse,
  CardChangeRequest,
  FactoryToolCatalog,
  OMConfigInfo,
  PersonalModelDefaultsResponse,
  ProvidersResponse,
  RunQueueResponse,
  SessionModelCatalog,
  SettingsModelCatalog,
  WorkItemFilterOptionsResponse,
} from '@internal/factory-contract';
import {
  BOARD_PHASES_SORTS,
  CHAT_PLATFORMS,
  FACTORY_TOOL_GROUPS,
  boardPhasesResponseSchema,
  cardSchema,
  cardStampSchema,
  decisionListResponseSchema,
  entitySchema,
  runQueueResponseSchema,
  workItemActivityResponseSchema,
  workItemFilterOptionsResponseSchema,
  workItemListResponseSchema,
  workItemRunStateResponseSchema,
  workItemSessionRepositoryResponseSchema,
  workItemStartersResponseSchema,
  cardRuleGroupSchema,
  CLOSE_REASONS,
  INTAKE_ROUTE_RULE_FIELDS,
  intakeRouteTargetSchema,
  MODEL_PACK_ID_PATTERN,
  MODEL_THINKING_LEVELS,
  PULL_REQUEST_STATUSES,
  ROUTE_EVENTS,
  routeEventsProblem,
  ruleGroupSchema,
  boardCatalogResponseSchema,
  STATUS_EVENTS,
} from '@internal/factory-contract';
import { storedIconFormatSchema } from '@internal/icons';

export {
  BOARD_PHASES_SORTS,
  boardPhasesResponseSchema,
  runQueueResponseSchema,
  workItemActivityResponseSchema,
  workItemFilterOptionsResponseSchema,
  workItemSessionRepositoryResponseSchema,
  workItemStartersResponseSchema,
};
export type { BoardPhasesResponse, RunQueueResponse, WorkItemFilterOptionsResponse };
import { MIN_OBSERVATION_THRESHOLD } from '@mastra/code-sdk/constants';
import { THINKING_LEVEL_VALUES } from '@mastra/code-sdk/thinking';
import type { ThinkingLevelSetting } from '@mastra/code-sdk/thinking';

import { validateSkillContent } from '@mastra/core/skills';
import { z } from 'zod';
import { storedBoardDefinitionSchema, storedBoardInputSchema, storedPhaseInputSchema } from '../boards/stored-board.js';
import { MODEL_PACK_MODELS_MAX, MODEL_PACK_NAME_MAX, MODEL_PACKS_MAX, modelIdSchema } from '../model-packs.js';
import type { ModelPackSet } from '../model-packs.js';
import { BOARD_IDENTIFIER_RE, MAX_BOARD_IDENTIFIER_LENGTH } from '../rules/validation.js';
import {
  SESSION_ROW_ALL_OWNERS,
  SESSION_ROW_GROUP_BYS,
  SESSION_ROW_PINS_MAX,
  SESSION_ROW_SORTS,
  SESSION_ROW_STATUSES,
  SESSION_ROW_UPDATED_WITHIN,
  SESSION_ROW_WINDOW_MAX,
  SESSION_ROW_WINDOWS_MAX,
  sessionRowOwnerSchema,
  sessionRowSourceSchema,
} from '../session/session-row-query.js';
import { MAX_INTAKE_ROUTES_PER_BOARD } from '../storage/domains/boards/base.js';
import { FACTORY_MODEL_SCOPES } from '../storage/domains/projects/base.js';
import {
  UUID_PATTERN,
  uuidSchema,
  nullableTrimmed,
  environmentRepositorySchema,
  environmentSandboxSchema,
  environmentBuildTriggersSchema,
  environmentLastBuildSchema,
  RESERVED_SANDBOX_ENV_NAMES,
  MAX_SANDBOX_ENV_VALUE_LENGTH,
  sandboxEnvNameSchema,
  sandboxEnvAppliesToSchema,
  sandboxEnvPathSchema,
  sandboxEnvSetBodySchema,
  sandboxEnvUpdateBodySchema,
  sandboxEnvSchema,
  sandboxEnvsListResponseSchema,
  sandboxEnvResponseSchema,
  projectEnvironmentResponseSchema,
  environmentRepositoryPatchSchema,
  updateProjectEnvironmentBodySchema,
} from './environment-contracts.js';

export {
  UUID_PATTERN,
  environmentSandboxSchema,
  environmentBuildTriggersSchema,
  environmentLastBuildSchema,
  RESERVED_SANDBOX_ENV_NAMES,
  MAX_SANDBOX_ENV_VALUE_LENGTH,
  sandboxEnvNameSchema,
  sandboxEnvAppliesToSchema,
  sandboxEnvSetBodySchema,
  sandboxEnvUpdateBodySchema,
  projectEnvironmentResponseSchema,
  updateProjectEnvironmentBodySchema,
};

export const THINKING_LEVELS = THINKING_LEVEL_VALUES as [ThinkingLevelSetting, ...ThinkingLevelSetting[]];

export type FactoryRouteContract = {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  description: string;
  pathSchema?: z.ZodType;
  querySchema?: z.ZodType;
  bodySchema?: z.ZodType;
  responseSchema: z.ZodType;
};

const nonEmptyTrimmed = (max: number) => z.string().trim().min(1).max(max);
const rawBoundedTrimmed = (max: number) =>
  z
    .string()
    .max(max)
    .transform(value => value.trim())
    .pipe(z.string().min(1));
/** Card description: trimmed, and blank clears it. */
const descriptionSchema = z
  .string()
  .max(8000)
  .transform(value => value.trim() || null)
  .nullable();
const trimmedUuidSchema = z.string().trim().regex(new RegExp(UUID_PATTERN));
const projectPathSchema = z.object({ id: uuidSchema });
const projectDecisionPathSchema = z.object({ id: uuidSchema, decisionId: uuidSchema });
const boardPathSchema = z.object({ id: uuidSchema, boardKey: z.string().min(1).max(MAX_BOARD_IDENTIFIER_LENGTH) });
const boardRevisionSchema = z.number().int().min(1);
/** Send the `revision` you read so a concurrent edit is not overwritten. */
export const boardResetBodySchema = z.object({ expectedRevision: boardRevisionSchema });
/** A board's definition; send the `revision` you read so a concurrent edit is not overwritten. */
export const replaceBoardBodySchema = storedBoardDefinitionSchema.extend({ expectedRevision: boardRevisionSchema });
export const boardDeleteQuerySchema = z.object({ expectedRevision: z.coerce.number().int().min(1) });
const storedBoardResponseSchema = z.object({
  board: z.object({
    key: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    icon: storedIconFormatSchema.nullable(),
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
const intakeRoutePathSchema = z.object({ id: uuidSchema, routeId: uuidSchema });
const boardIdentifierSchema = z.string().max(MAX_BOARD_IDENTIFIER_LENGTH).regex(BOARD_IDENTIFIER_RE);
const intakeRouteWhenSchema = ruleGroupSchema(INTAKE_ROUTE_RULE_FIELDS);
const intakeRouteFields = {
  name: nonEmptyTrimmed(120),
  enabled: z.boolean(),
  /** Which cards the route applies to; null matches every card. Event routes can test `event.type` and `event.reason`. */
  when: intakeRouteWhenSchema.nullable(),
  /** Where matching cards land. */
  target: intakeRouteTargetSchema,
  /**
   * The events the route handles. `work_item.opened` files new issues and `pull_request.opened` new
   * pull requests with no card (and moves the card of an issue whose pull request opens); the others
   * move existing cards. `work_item.created`, the legacy event, files both and is kept as written.
   */
  on: z
    .array(z.enum(ROUTE_EVENTS, { error: issue => routeEventsProblem([String(issue.input)], null) ?? undefined }))
    .superRefine((on, ctx) => {
      const problem = routeEventsProblem(on, null);
      if (problem) ctx.addIssue({ code: 'custom', message: problem });
    }),
};
export const intakeRouteInputSchema = z
  .object({
    name: intakeRouteFields.name,
    enabled: intakeRouteFields.enabled.default(true),
    when: intakeRouteFields.when.default(null),
    target: intakeRouteFields.target,
    on: intakeRouteFields.on.optional(),
    /** Restores a route read with `pullRequestOpenedMovesOnly` as it was: moving cards on `pull_request.opened`, filing none. */
    pullRequestOpenedMovesOnly: z.literal(true).optional(),
  })
  .strict();
/** Changes the named fields; send the `revision` you read so a concurrent edit is not overwritten. */
export const intakeRoutePatchSchema = z
  .object({
    name: intakeRouteFields.name.optional(),
    enabled: intakeRouteFields.enabled.optional(),
    when: intakeRouteFields.when.optional(),
    target: intakeRouteFields.target.optional(),
    on: intakeRouteFields.on.optional(),
    expectedRevision: boardRevisionSchema,
  })
  .strict()
  .refine(({ expectedRevision: _revision, ...fields }) => Object.values(fields).some(value => value !== undefined), {
    message: 'Change at least one field.',
  });
/** Bounds a whole-project reorder, which names every rule of every board. */
const MAX_PROJECT_INTAKE_ROUTES = 10_000;
export const intakeRouteReorderBodySchema = z
  .object({
    /** Reorders only this board's rules, within the places they hold; omitted, the whole project's. */
    boardKey: z.string().min(1).max(MAX_BOARD_IDENTIFIER_LENGTH).optional(),
    /** Every rule of the board (or of the project), once each, in the new order. */
    ids: z
      .array(uuidSchema)
      .min(1)
      .max(MAX_PROJECT_INTAKE_ROUTES)
      .refine(ids => new Set(ids).size === ids.length, { message: 'Each route may appear only once.' }),
  })
  .strict()
  .refine(({ boardKey, ids }) => boardKey === undefined || ids.length <= MAX_INTAKE_ROUTES_PER_BOARD, {
    message: `A board has at most ${MAX_INTAKE_ROUTES_PER_BOARD} intake rules.`,
    path: ['ids'],
  });
const intakeRouteSchema = z.object({
  id: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  /** 0 is evaluated first. */
  position: z.number().int(),
  when: intakeRouteWhenSchema.nullable(),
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
const intakeRouteResponseSchema = z.object({ intakeRoute: intakeRouteSchema });
const intakeRouteListResponseSchema = z.object({
  intakeRoutes: z.array(intakeRouteSchema),
  /** Whether the caller may add, edit, reorder, or delete routes. */
  canEdit: z.boolean(),
});
const intakeRerouteResponseSchema = z.object({
  total: z.number().int(),
  moves: z.array(z.object({ fromBoard: z.string(), toBoard: z.string(), count: z.number().int() })),
});
const intakeRerouteApplyResponseSchema = z.object({ moved: z.number().int(), skipped: z.number().int() });
const intakeRouteListQuerySchema = z
  .object({
    /** Lists only this board's rules, in their order. */
    boardKey: z.string().min(1).max(MAX_BOARD_IDENTIFIER_LENGTH).optional(),
  })
  .strict();
const intakeOrderResponseSchema = z.object({
  /** Every board of the project, in the order intake asks them. */
  boards: z.array(z.object({ boardKey: z.string(), name: z.string() })),
  /**
   * `derived` follows the rule list until an admin sets the order; then it is `explicit`. A project
   * created with intake order has its own order from the start, so it is `explicit` from the start.
   */
  origin: z.enum(['derived', 'explicit']),
  /** Whether the caller may change the order. */
  canEdit: z.boolean(),
});
export const intakeOrderBodySchema = z
  .object({
    /** Every board of the project, once each, in the new order. */
    boardKeys: z
      .array(z.string().min(1).max(MAX_BOARD_IDENTIFIER_LENGTH))
      .min(1)
      .max(MAX_PROJECT_INTAKE_ROUTES)
      .refine(keys => new Set(keys).size === keys.length, { message: 'Each board may appear only once.' }),
  })
  .strict();
const intakeDecisionSchema = z.object({
  id: z.string(),
  outcome: z.enum(['placed', 'not_routed', 'rule_skipped', 'rule_retired']),
  /** How it was decided: `route-list` only on decisions older releases made by the whole route list. */
  evaluator: z.enum(['route-list', 'intake-order']),
  boardKey: z.string().nullable(),
  routeId: z.string().nullable(),
  /** Why no board took it. */
  reason: z.string().nullable(),
  sourceKey: z.string().nullable(),
  title: z.string(),
  url: z.string().nullable(),
  decidedAt: z.string(),
});
const intakeNotRoutedQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    /** The `nextCursor` of the page before. */
    cursor: z.string().min(1).max(200).optional(),
  })
  .strict();
const intakeNotRoutedResponseSchema = z.object({
  /** Oldest first. */
  notRouted: z.array(intakeDecisionSchema),
  /** Pass as `cursor` for the next page; null on the last. */
  nextCursor: z.string().nullable(),
  /** Whether the caller may route an item again. */
  canEdit: z.boolean(),
});
const intakeSkippedResponseSchema = z.object({
  /** Card-move rules that matched but whose target couldn't take the card, in the last 30 days. */
  skipped: z.array(z.object({ routeId: z.string(), count: z.number().int(), latest: intakeDecisionSchema })),
});
const intakeDecisionPathSchema = z.object({ id: uuidSchema, decisionId: uuidSchema });
const intakeRouteAgainResponseSchema = z.object({
  /** The item is queued to be filed here; the card appears once the dispatcher files it. */
  status: z.literal('queued'),
  boardKey: z.string(),
  phaseKey: z.string(),
  routeId: z.string(),
});
/** A board's rules as edited, not saved yet: they stand in for all of that board's rules. */
const intakeDraftBoardSchema = z
  .object({
    boardKey: z.string().min(1).max(MAX_BOARD_IDENTIFIER_LENGTH),
    routes: z
      .array(
        z
          .object({
            /** The saved rule this edits, so its counts line up; omitted for a new rule. */
            id: uuidSchema.optional(),
            name: intakeRouteFields.name,
            enabled: intakeRouteFields.enabled.default(true),
            when: intakeRouteFields.when.default(null),
            target: z
              .object({
                phaseKey: z.string().min(1).max(MAX_BOARD_IDENTIFIER_LENGTH).nullable().optional(),
                /** On a card-move rule: the board the card moves to; unset keeps it on this board. */
                moveToBoardKey: intakeRouteTargetSchema.shape.moveToBoardKey,
              })
              .strict(),
            on: intakeRouteFields.on.optional(),
          })
          .strict(),
      )
      .max(MAX_INTAKE_ROUTES_PER_BOARD),
  })
  .strict();
const intakeDraftFields = {
  /** Unsaved rules, board by board; boards not named run their saved rules. */
  boards: z
    .array(intakeDraftBoardSchema)
    .max(MAX_PROJECT_INTAKE_ROUTES)
    .refine(boards => new Set(boards.map(board => board.boardKey)).size === boards.length, {
      message: 'Each board may appear only once.',
    })
    .optional(),
  /** An unsaved intake order; omitted, the saved one. */
  order: intakeOrderBodySchema.shape.boardKeys.optional(),
};
export const intakeDryRunBodySchema = z.object(intakeDraftFields).strict();
const intakePlacementSchema = z.object({ boardKey: z.string(), routeId: z.string(), phase: z.string() });
const intakeKeysByBoardSchema = z.array(z.object({ boardKey: z.string(), keys: z.array(z.string()) }));
const intakeDryRunResponseSchema = z.object({
  /** How many of the project's newest items (at most 200) were decided, from their stored facts. */
  sampled: z.number().int(),
  /** Every board in intake order, with what it and each of its rules would take. */
  boards: z.array(
    z.object({
      boardKey: z.string(),
      name: z.string(),
      /** Keys of the items the board would take. */
      takes: z.array(z.string()),
      /** Items its rules matched that another board took first, by that board. */
      lostTo: intakeKeysByBoardSchema,
      rules: z.array(
        z.object({
          /** A rule not saved yet reads `draft:<boardKey>:<index>`. */
          routeId: z.string(),
          name: z.string().nullable(),
          enabled: z.boolean(),
          takes: z.array(z.string()),
          /** Items it matched but an earlier rule took, by the board that took them. */
          lost: intakeKeysByBoardSchema,
          /** Cards it actually filed in the last 30 days. */
          filed: z.number().int(),
        }),
      ),
    }),
  ),
  /** Keys of the items no board would take. */
  notRouted: z.array(z.string()),
  /** With unsaved rules or order: how many items land somewhere other than the saved ones put them. */
  changed: z.number().int().optional(),
  items: z.array(
    z.object({
      key: z.string(),
      /** The card's id, or the Not routed decision's. */
      id: z.string(),
      kind: z.enum(['card', 'not_routed']),
      title: z.string(),
      url: z.string().nullable(),
      placement: intakePlacementSchema.nullable(),
      /** Every rule that matched and could take it, in the order intake asked them; the first won. */
      matched: z.array(z.object({ boardKey: z.string(), routeId: z.string() })),
      /** With unsaved rules or order: where the saved ones put it. */
      before: intakePlacementSchema.nullable().optional(),
    }),
  ),
  /** Whether the caller may run unsaved rules or order. */
  canEdit: z.boolean(),
});
/** The most labels or assignees one test event may name on each side. */
const MAX_TEST_EVENT_NAMES = 100;
const itemChangeSchema = z
  .object({
    added: z.array(z.string().min(1).max(500)).max(MAX_TEST_EVENT_NAMES).default([]),
    removed: z.array(z.string().min(1).max(500)).max(MAX_TEST_EVENT_NAMES).default([]),
  })
  .strict();
/** A status event as card-move rules read it. */
const intakeTestEventSchema = z
  .object({
    type: z.enum(STATUS_EVENTS),
    /** On `work_item.closed`. */
    reason: z.enum(CLOSE_REASONS).optional(),
    /** On an update: the labels and assignees it changed. */
    labels: itemChangeSchema.optional(),
    assignees: itemChangeSchema.optional(),
    /** On a pull request event: whether that pull request's author is trusted. */
    pullRequestTrusted: z.boolean().optional(),
  })
  .strict();
export const intakeTestBodySchema = z
  .object({
    ...intakeDraftFields,
    /** An issue or pull request URL; one the Factory has never seen is fetched once, read-only, from a linked source. */
    url: z.string().trim().url().max(2000).optional(),
    /** A recent item: a card's id, or a Not routed decision's. */
    itemId: uuidSchema.optional(),
    /** A status event to try on the item's card, as if it had just happened; its recent events are replayed either way. */
    event: intakeTestEventSchema.optional(),
  })
  .strict()
  .refine(body => (body.url === undefined) !== (body.itemId === undefined), {
    message: 'Send either a url or an itemId.',
  });
const failedConditionSchema = z.object({
  field: z.string(),
  operator: z.string(),
  value: z.unknown().optional(),
  /** The item's value for the field; null when it has none. */
  actual: z.unknown(),
});
const intakeTestResponseSchema = z.object({
  item: z.object({
    title: z.string(),
    url: z.string().nullable(),
    /** `card` and `not_routed` are items the Factory has; `fetched` was read from its provider for this test. */
    kind: z.enum(['card', 'not_routed', 'fetched']),
    id: z.string().nullable(),
  }),
  placement: intakePlacementSchema.nullable(),
  /** Why no board takes it. */
  reason: z.string().nullable(),
  /** What this answer leaves out, such as a fetched pull request joining an existing card instead. */
  note: z.string().nullable(),
  /** Every board in intake order and every placing rule on it, with what it answered. */
  boards: z.array(
    z.object({
      boardKey: z.string(),
      name: z.string(),
      rules: z.array(
        z.object({
          routeId: z.string(),
          name: z.string().nullable(),
          phase: z.string(),
          /** `took` decides; `lost` matched after the rule that took it; `phase_refuses` matched but its phase can't hold the item. */
          outcome: z.enum(['took', 'lost', 'no_match', 'phase_refuses', 'disabled']),
          /** With `no_match`: the conditions it failed on. */
          failed: z.array(failedConditionSchema).optional(),
          /** With `lost`: the rule that took it. */
          to: z.object({ boardKey: z.string(), routeId: z.string() }).optional(),
        }),
      ),
    }),
  ),
  /** On a card: where it is now, and the intake rule that filed it, if one did. */
  current: z.object({ boardKey: z.string(), phase: z.string().nullable(), routeId: z.string().nullable() }).nullable(),
  /**
   * On a card: the event sent in the request, then its recent status events newest first, each
   * replayed against today's rules (or the draft) and the card as it is now.
   */
  moves: z.array(
    z.object({
      /** The stored event's decision; null for the event sent in the request. */
      decisionId: z.string().nullable(),
      at: z.string().nullable(),
      event: z.object({
        type: z.enum(STATUS_EVENTS),
        reason: z.enum(CLOSE_REASONS).optional(),
        labels: z.object({ added: z.array(z.string()), removed: z.array(z.string()) }).optional(),
        assignees: z.object({ added: z.array(z.string()), removed: z.array(z.string()) }).optional(),
        pullRequestTrusted: z.boolean().optional(),
      }),
      /**
       * `moves` to `to`; `stays` where it is; `rule_default` leaves it to the integration's own move
       * (to `phase`, when there is one) because no rule takes it; `ignored` when the event can't move
       * a card in its state, with `reason`; `unknown` when an update burst reaches back past the
       * history read, with `reason`.
       */
      outcome: z.enum(['moves', 'stays', 'rule_default', 'ignored', 'unknown']),
      to: z.object({ boardKey: z.string(), phase: z.string(), routeId: z.string() }).nullable(),
      phase: z.string().nullable(),
      reason: z.string().nullable(),
      /** Every rule on the card's board that handles the event, top to bottom. */
      rules: z.array(
        z.object({
          routeId: z.string(),
          name: z.string().nullable(),
          /** `skipped` matched but its target board or phase can't take the card, with `reason`. */
          outcome: z.enum(['took', 'lost', 'no_match', 'skipped', 'disabled']),
          failed: z.array(failedConditionSchema).optional(),
          to: z.object({ boardKey: z.string(), routeId: z.string() }).optional(),
          reason: z.string().optional(),
        }),
      ),
    }),
  ),
});
const workItemPathSchema = z.object({ id: uuidSchema });
const transitionPathSchema = z.object({ id: uuidSchema, workItemId: uuidSchema });

const modelPackSchema = z
  .object({
    id: z.string().regex(MODEL_PACK_ID_PATTERN, 'A pack ID is 1 to 64 letters, digits, "-" or "_"'),
    name: z
      .string()
      .trim()
      .min(1, 'A pack needs a name')
      .max(MODEL_PACK_NAME_MAX, `A pack name is at most ${MODEL_PACK_NAME_MAX} characters`),
    models: z
      .array(z.object({ modelId: modelIdSchema, thinkingLevel: z.enum(THINKING_LEVELS) }))
      .min(1, 'A pack needs at least one model')
      .max(MODEL_PACK_MODELS_MAX, `A pack holds at most ${MODEL_PACK_MODELS_MAX} models`),
  })
  .refine(pack => new Set(pack.models.map(model => model.modelId)).size === pack.models.length, {
    message: 'A pack cannot list the same model twice',
    path: ['models'],
  });

const modelPacksSchema = z.array(modelPackSchema).max(MODEL_PACKS_MAX, `There can be at most ${MODEL_PACKS_MAX} packs`);
const defaultModelPackIdSchema = z.string().nullable();

function modelPackSetProblem({ modelPacks, defaultModelPackId }: ModelPackSet): string | undefined {
  if (new Set(modelPacks.map(pack => pack.id)).size !== modelPacks.length) return 'Two packs cannot share an ID';
  if (new Set(modelPacks.map(pack => pack.name.toLowerCase())).size !== modelPacks.length) {
    return 'Two packs cannot share a name';
  }
  if (modelPacks.length === 0) {
    return defaultModelPackId === null ? undefined : 'There is no default pack when there are no packs';
  }
  return modelPacks.some(pack => pack.id === defaultModelPackId)
    ? undefined
    : 'The default pack must be one of the packs';
}

export const modelPackSetSchema = z
  .object({ modelPacks: modelPacksSchema, defaultModelPackId: defaultModelPackIdSchema })
  .superRefine((set, ctx) => {
    const problem = modelPackSetProblem(set);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });

/** The caller's own model defaults: their default model, and the model packs they route on. */
const personalModelDefaultsResponseSchema = z.object({
  modelId: z.string().nullable(),
  thinkingLevel: z.enum(THINKING_LEVELS).nullable(),
  modelPacks: modelPacksSchema,
  defaultModelPackId: defaultModelPackIdSchema,
}) satisfies z.ZodType<PersonalModelDefaultsResponse>;

const projectSchema = entitySchema;
const projectResponseSchema = z.object({ project: projectSchema });

/**
 * A repository linked to a project, as the project list returns it: fields of the link and of the repository
 * only, never the installation behind the connection.
 */
export const projectListRepositorySchema = z.object({
  projectRepositoryId: z.string(),
  connectionId: z.string(),
  integrationId: z.string(),
  repositoryId: z.string(),
  // These three are null when the repository row behind the link is missing.
  externalId: z.string().nullable(),
  slug: z.string().nullable(),
  defaultBranch: z.string().nullable(),
  /** The branch set on the link; null means the repository's default branch. */
  branch: z.string().nullable(),
});
export type ProjectListRepository = z.infer<typeof projectListRepositorySchema>;

const projectListItemSchema = projectSchema.and(z.object({ repositories: z.array(projectListRepositorySchema) }));
const workItemResponseSchema = z.object({ workItem: cardSchema });
const decisionResponseSchema = z.object({ decision: entitySchema });

export const createProjectBodySchema = z.object({
  name: nonEmptyTrimmed(200),
  description: nullableTrimmed(2_000).optional().default(null),
  defaultModelId: modelIdSchema.optional(),
  modelScope: z.enum(FACTORY_MODEL_SCOPES).optional(),
});

export const updateProjectBodySchema = z
  .object({
    name: nonEmptyTrimmed(200).optional(),
    description: nullableTrimmed(2_000).optional(),
    defaultModelId: modelIdSchema.optional(),
    modelScope: z.enum(FACTORY_MODEL_SCOPES).optional(),
    modelPacks: modelPacksSchema.optional(),
    defaultModelPackId: defaultModelPackIdSchema.optional(),
    /** @deprecated Ignored. Each board phase starts its own runs with `autoStart` and `autoStartWhen`. */
    autoRunEnabled: z.boolean().optional(),
    /** @deprecated Ignored. Plans are approved per board with `exitTool.autoApprove`; Work's always wait for a person. */
    autoApprovePlans: z.boolean().optional(),
    /** @deprecated Ignored. The review skill decides whether to publish its test check. */
    reviewTestChecksEnabled: z.boolean().optional(),
    /** @deprecated Ignored. A card is self-reviewed when its board has a self-review phase. */
    selfReviewEnabled: z.boolean().optional(),
  })
  .refine(input => Object.keys(input).length > 0, { message: 'At least one project field is required' })
  .transform(({ modelPacks, defaultModelPackId, ...fields }, ctx) => {
    if (modelPacks === undefined && defaultModelPackId === undefined) return { ...fields, modelPackSet: undefined };
    if (modelPacks === undefined || defaultModelPackId === undefined) {
      ctx.addIssue({ code: 'custom', message: 'Send modelPacks and defaultModelPackId together' });
      return z.NEVER;
    }
    const modelPackSet = { modelPacks, defaultModelPackId };
    const problem = modelPackSetProblem(modelPackSet);
    if (problem) {
      ctx.addIssue({ code: 'custom', message: problem });
      return z.NEVER;
    }
    return { ...fields, modelPackSet };
  });

const environmentBuildStatusSchema = z.enum(['pending', 'building', 'ready', 'failed', 'unknown']);

export const environmentBuildStartResponseSchema = z.object({
  outcome: z.enum(['started', 'skipped', 'unavailable', 'failed']),
  buildId: z.string().optional(),
  templateId: z.string().optional(),
  reason: z.string().optional(),
});

export const environmentBuildSchema = z.object({
  buildId: z.string(),
  status: environmentBuildStatusSchema,
  templateId: z.string().optional(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  error: z.string().optional(),
  /** The build step that failed, when the provider reports one. */
  failedStep: z.string().optional(),
  /** One page of the log from the read's `logsOffset` on; absent when no offset was asked for. */
  logs: z.array(z.string()).optional(),
});

export const environmentBuildsResponseSchema = z.object({ builds: z.array(environmentBuildSchema) });
export const environmentBuildResponseSchema = z.object({ build: environmentBuildSchema });

const buildPathSchema = projectPathSchema.extend({ buildId: z.string().min(1) });

/**
 * `logsOffset` asks for one page of the build's log from that line on; read the
 * next page at `logsOffset` plus the lines returned. Without it, only the status.
 */
export const environmentBuildQuerySchema = z.object({ logsOffset: z.coerce.number().int().min(0).optional() });

const stagesSchema = z
  .array(
    z
      .string()
      .max(64)
      .regex(/^[a-z0-9][a-z0-9_-]*$/i),
  )
  .min(1)
  .max(16)
  .refine(stages => new Set(stages).size === stages.length, { message: 'Stages must be unique' });

const externalSourceSchema = z
  .object({
    integrationId: z.string().min(1).max(128),
    type: z.string().min(1).max(128),
    externalId: z.string().min(1).max(512),
    url: z.string().max(2_048).optional(),
  })
  .nullable();

const sessionSchema = z.object({
  sessionId: z.string().min(1).max(512),
  branch: z.string().min(1).max(512),
  threadId: z.string().min(1).max(512),
});

const boundedLimitSchema = (defaultValue: number, max: number) =>
  z
    .string()
    .optional()
    .transform(value => {
      const parsed = value ? Number.parseInt(value, 10) : defaultValue;
      return Number.isFinite(parsed) ? Math.max(1, Math.min(max, parsed)) : defaultValue;
    });
/** Without `sessionId`, `scope`, `started`, `source` or `workItemId`, the list is the whole board. */
const workItemListQuerySchema = z
  .object({
    /** Repeatable. Narrows the list to the cards that hold these sessions and the cards related to them. */
    sessionId: z.array(sessionSchema.shape.sessionId).optional(),
    /** `sessions` narrows the list to the cards that hold any session and the cards related to them. */
    scope: z.enum(['sessions']).optional(),
    /** `false` narrows the list to the cards that hold no session, most recently updated first. */
    started: z.enum(['false']).optional(),
    /** With `started=false`: words the card must all answer, as the phases' `q` reads them. */
    q: z.string().max(200).optional(),
    /** With `started=false`: how many cards to send. */
    limit: boundedLimitSchema(20, 50),
    /** Repeatable. Narrows the list to the cards filed from these sources, each named by its id or its URL. */
    source: z.array(z.string().min(1).max(512)).min(1).max(100).optional(),
    /**
     * Repeatable. Narrows the list to the cards with these ids; an id no card has lists nothing.
     * Each card comes with the `version` the phases read names it by.
     */
    workItemId: z.array(uuidSchema).min(1).max(100).optional(),
    /**
     * The `cursor` of the whole board this reader holds: the answer is then what moved since. One
     * this server did not issue reads as none, and the board answers whole.
     */
    since: z
      .string()
      .regex(/^\d{1,15}$/)
      .optional()
      .catch(undefined),
  })
  .refine(query => !(query.scope && query.sessionId), {
    path: ['scope'],
    message: 'Send scope or sessionId, not both',
  })
  .refine(query => !(query.started && (query.scope || query.sessionId)), {
    path: ['started'],
    message: 'Send started without scope or sessionId',
  })
  .refine(query => query.q === undefined || query.started !== undefined, {
    path: ['q'],
    message: 'Send q only with started=false',
  })
  .refine(query => !(query.source && (query.started || query.scope || query.sessionId)), {
    path: ['source'],
    message: 'Send source without started, scope or sessionId',
  })
  .refine(query => !(query.workItemId && (query.source || query.started || query.scope || query.sessionId)), {
    path: ['workItemId'],
    message: 'Send workItemId without source, started, scope or sessionId',
  })
  // A narrowed list is not the board a cursor names, so it answers as it does without one.
  .transform(query =>
    query.sessionId || query.scope || query.started || query.source || query.workItemId
      ? { ...query, since: undefined }
      : query,
  );

export const workItemActivityQuerySchema = z.object({
  since: z.iso.datetime({ offset: true }).transform(since => Date.parse(since)),
});

const countSchema = z.number().int().nonnegative();

/** Repeatable. The values picked for one filter: a card matches on any of them, and none picks every card. */
const pickedValuesSchema = z
  .array(z.string().min(1).max(512))
  .max(100)
  .default([])
  .transform(values => new Set(values));

/** `<phase>:<count>`: how many cards of one phase to list. */
const phaseWindowSchema = z
  .string()
  .transform((entry): [phase: string, count: string] => {
    const colon = entry.lastIndexOf(':');
    return [entry.slice(0, Math.max(colon, 0)), entry.slice(colon + 1)];
  })
  .pipe(
    z.tuple([
      boardIdentifierSchema,
      z
        .string()
        .regex(/^[1-9]\d{0,5}$/)
        .transform(Number),
    ]),
  );

/** One view of a board: its order, its search and filters, and how deep each phase is listed. */
export const boardPhasesQuerySchema = z.object({
  /** `recent-mine` puts the cards the signed-in user last moved into the phase before the others. */
  sort: z.enum(BOARD_PHASES_SORTS).default('recent'),
  /**
   * Words the card must all answer: each one in its title, key, number or source id, or in the key of
   * a pull request attached to it, or naming its id or one of its branches whole. A number or key with
   * its `#` or `!` (`#12`, `acme/app#12`) is read whole: it never finds `#123`. A pasted link finds
   * the card carrying the issue or pull request it names, whatever page of it the link opens; a link
   * to a repository or project finds the cards it holds; a link to a Factory card finds that card.
   */
  q: z.string().max(200).optional(),
  /** A provider (`github`, `linear`, `manual`…), or `pull-request` for every card that has one. */
  source: pickedValuesSchema,
  /** Linear project ids. Picked without `source`, they keep Linear cards only. */
  linearProject: pickedValuesSchema,
  /** A card matches when it carries every one of them. */
  label: pickedValuesSchema,
  /**
   * `with` keeps cards that have a pull request: their own, one attached, or one held by another card
   * that names this card's issue as resolved (`closesWorkItemIds`). `without` keeps the others.
   */
  pullRequest: pickedValuesSchema,
  /**
   * `untrusted` keeps GitHub and GitLab cards whose author lacks write access, including those with no
   * trust stamp, as intake reads `item.trusted`. `trusted` keeps the rest: those authors, Factory, and
   * cards from sources no outsider can file (Linear, manual and similar).
   */
  trust: pickedValuesSchema,
  /** Participant ids (`github:octocat`, `factory:<user id>`) related to the card in any way. */
  teammate: pickedValuesSchema,
  author: pickedValuesSchema,
  assignee: pickedValuesSchema,
  reviewer: pickedValuesSchema,
  /** Factory users who created the card, moved it or started a session on it. */
  worked: pickedValuesSchema,
  /** How many cards each phase lists. */
  limit: boundedLimitSchema(50, 200),
  /**
   * Repeatable `<phase>:<count>`: lists that phase's first `count` cards instead of `limit`.
   * One for a phase the board does not have is ignored.
   */
  window: z
    .array(phaseWindowSchema)
    .max(64)
    .default([])
    .refine(windows => new Set(windows.map(([phase]) => phase)).size === windows.length, {
      message: 'Send one window per phase',
    })
    .transform(windows => new Map(windows)),
  /**
   * A card to answer for wherever it lies: the answer names it with its place in each phase, and
   * `cards=true` sends its body. No phase is listed deeper for it.
   */
  item: uuidSchema.optional(),
  /** `true` also sends the body of every card the answer names. */
  cards: z.enum(['true']).optional(),
});

type BoardPhasesQueryFilter = {
  [Field in keyof z.output<typeof boardPhasesQuerySchema>]-?: z.output<
    typeof boardPhasesQuerySchema
  >[Field] extends Set<string>
    ? Field
    : never;
}[keyof z.output<typeof boardPhasesQuerySchema>];
// The board's clients send BOARD_PHASES_FILTERS; this fails to compile when the query schema's filters drift from it.
const boardPhasesFiltersMatch: [BoardPhasesQueryFilter] extends [BoardPhasesFilter]
  ? [BoardPhasesFilter] extends [BoardPhasesQueryFilter]
    ? true
    : false
  : false = true;
void boardPhasesFiltersMatch;

export type BoardPhasesQuery = z.output<typeof boardPhasesQuerySchema>;

/** `<group key>:<count>`: how many rows of one group to list. Group keys hold colons, so the count follows the last. */
const sessionRowWindowSchema = z
  .string()
  .transform((entry): [group: string, count: string] => {
    const colon = entry.lastIndexOf(':');
    return [entry.slice(0, Math.max(colon, 0)), entry.slice(colon + 1)];
  })
  .pipe(
    z.tuple([
      z.string().min(1).max(512),
      z
        .string()
        .regex(/^[1-9]\d{0,2}$/)
        .transform(Number)
        .pipe(z.number().max(SESSION_ROW_WINDOW_MAX)),
    ]),
  );

const sessionIdQuerySchema = z.string().min(1).max(512);

export const sessionRowsQuerySchema = z.object({
  sort: z.enum(SESSION_ROW_SORTS).default('activity'),
  groupBy: z.enum(SESSION_ROW_GROUP_BYS).default('none'),
  /** `all`, `mine`, or `owner:<user id>`. */
  owner: sessionRowOwnerSchema.default(SESSION_ROW_ALL_OWNERS),
  status: z.enum(SESSION_ROW_STATUSES).optional(),
  updated: z.enum(SESSION_ROW_UPDATED_WITHIN).optional(),
  /** `board:<board id>`, `user`, `slack` or `discord`: keeps the rows that start there. */
  source: sessionRowSourceSchema.optional(),
  /** `true` lists a card's other sessions under its row. */
  children: z.enum(['true']).optional(),
  /** Repeatable. Sessions listed before every other one of their group. */
  pin: z
    .array(sessionIdQuerySchema)
    .max(SESSION_ROW_PINS_MAX)
    .default([])
    .transform(ids => new Set(ids)),
  /** The session the reader has open: its group lists it however deep it lies. */
  open: sessionIdQuerySchema.optional(),
  /** Repeatable `<group key>:<count>`: lists that group's first `count` rows instead of `SESSION_ROW_WINDOW`. */
  window: z
    .array(sessionRowWindowSchema)
    .max(SESSION_ROW_WINDOWS_MAX)
    .default([])
    .refine(windows => new Set(windows.map(([group]) => group)).size === windows.length, {
      message: 'Send one window per group',
    })
    .transform(windows => new Map(windows)),
});

const sessionRowStatusSchema = z.enum(SESSION_ROW_STATUSES);

const changeRequestSchema = z.object({
  url: z.string().optional(),
  provider: z.enum(['github', 'gitlab']),
  number: z.number().optional(),
  status: z.enum(PULL_REQUEST_STATUSES).optional(),
  draft: z.boolean(),
  syncedAt: z.number().optional(),
}) satisfies z.ZodType<CardChangeRequest>;

const sessionRowFields = {
  session: z.object({
    id: z.string(),
    sessionId: z.string(),
    projectRepositoryId: z.string().nullable(),
    userId: z.string(),
    branch: z.string(),
    title: z.string().nullable(),
    visibility: z.enum(['org', 'private']),
    createdAt: z.string(),
    owner: z.object({ id: z.string(), name: z.string(), avatarUrl: z.string().optional() }).optional(),
  }),
  /** `factory` for a session the Factory runs on a card's branch, `user` for one a person started, in the web app or a chat. */
  origin: z.enum(['factory', 'user']),
  board: z.string().optional(),
  status: sessionRowStatusSchema,
  /** The status of the card's whole row: its most urgent session's. */
  cardStatus: sessionRowStatusSchema.optional(),
  pinned: z.boolean(),
  /** The card's last change for a card's session, else the session's. */
  updatedAt: z.string(),
  card: z
    .object({
      id: z.string(),
      title: z.string(),
      workItemUrl: z.string().nullable(),
      externalSource: z
        .object({
          integrationId: z.string(),
          type: z.string(),
          externalId: z.string(),
          workspaceId: z.string().optional(),
          url: z.string().optional(),
        })
        .nullable(),
    })
    .optional(),
  itemId: z.string().optional(),
  threadId: z.string().optional(),
  pullRequest: changeRequestSchema.optional(),
  cardSessionIds: z.array(z.string()).optional(),
  phaseLabel: z.string().optional(),
  runByFactory: z.literal(true).optional(),
  /** A followed card's session waiting on a person. */
  waitingSessionId: z.string().optional(),
};

const sessionRowSchema = z.object({
  ...sessionRowFields,
  /** With `children=true`: the card's other sessions. */
  childRows: z.array(z.object(sessionRowFields)).optional(),
});

export const sessionRowsResponseSchema = z.object({
  /** Rows of the project, whatever the filters. */
  total: countSchema,
  matching: countSchema,
  groups: z.array(
    z.object({
      /** `board:<id>`, `user`, `slack`, `discord`, `status:<status>`, `owner:<user id>` or `all`. */
      key: z.string(),
      /** Rows of this group that match the filters. */
      total: countSchema,
      openIndex: countSchema.optional(),
      /** The first of them in the view's order, keeping the open session. */
      rows: z.array(sessionRowSchema),
    }),
  ),
  /** Boards some row belongs to, whatever the filters. */
  boards: z.array(z.string()),
  /** Chat platforms some row started on, whatever the filters. Absent from older servers. */
  chatPlatforms: z.array(z.enum(CHAT_PLATFORMS)).optional(),
  /** People who own some row, whatever the filters. */
  owners: z.array(z.object({ userId: z.string(), name: z.string().optional(), avatarUrl: z.string().optional() })),
});

/**
 * What runs now in one project, for one reader. `sessionStatuses` and `cardStatuses` are what a sidebar row and a
 * board card show, worked out by the same rule. `runningSessionIds` and `parkedSessionIds` are the run facts behind
 * them, for the few readers that act on the run itself.
 */
export const sessionActivityResponseSchema = z.object({
  /**
   * Sessions with a run in flight on their thread. A host reads it to notice a run ending, not to show a status:
   * read `sessionStatuses` for that.
   */
  runningSessionIds: z.array(z.string()),
  /**
   * Sessions of a card, or of the reader, whose run waits on a person's answer to one of its tool calls: the
   * reader can answer it from the session, a submitted plan included. A session whose card waits on a proposed
   * move is not in it, though `sessionStatuses` shows it waiting.
   */
  parkedSessionIds: z.array(z.string()),
  /** The status of each card's sidebar row, by card id, for the cards neither idle nor done. */
  cardStatuses: z.record(z.string(), sessionRowStatusSchema),
  /** Cards one of whose sessions is running or parked on a person: no rival run may start on them. */
  sessionHeldCardIds: z.array(z.string()),
  /**
   * Each session's own status, by the id its row goes by, for the sessions the reader sees that are
   * neither idle nor done. A card's row shows its most urgent session's status instead. The status to show
   * for a session, wherever a host lists it.
   */
  sessionStatuses: z.record(z.string(), sessionRowStatusSchema),
  /** Cards in `cardStatuses` working, and waiting on a person. */
  cards: z.object({ working: countSchema, waiting: countSchema }),
});

export type SessionRowsQuery = z.output<typeof sessionRowsQuerySchema>;
export type SessionRow = z.infer<typeof sessionRowSchema>;
export type SessionRowsResponse = z.infer<typeof sessionRowsResponseSchema>;
export type SessionActivityResponse = z.infer<typeof sessionActivityResponseSchema>;

const sessionsSchema = z.record(z.string().min(1).max(64), sessionSchema);
const metadataSchema = z
  .union([z.record(z.string(), z.unknown()), z.null()])
  .refine(value => {
    try {
      return JSON.stringify(value).length <= 16 * 1024;
    } catch {
      return false;
    }
  }, 'Metadata exceeds 16 KiB')
  .transform(value => {
    if (value === null) return null;
    const {
      factoryRuleMaterializationKey: _materialization,
      factoryPullRequestReconciliation: _reconciliation,
      externalSourceMissingAt: _externalSourceMissingAt,
      ...metadata
    } = value;
    return metadata;
  });

export const createWorkItemBodySchema = z.object({
  title: rawBoundedTrimmed(500),
  description: descriptionSchema.optional(),
  board: z.string().min(1).max(128).optional(),
  externalSource: externalSourceSchema.optional(),
  parentWorkItemId: uuidSchema.nullable().optional(),
  stages: stagesSchema.optional(),
  sessions: sessionsSchema.optional(),
  metadata: metadataSchema.optional(),
});

export const updateWorkItemBodySchema = z
  .object({
    title: rawBoundedTrimmed(500).optional(),
    description: descriptionSchema.optional(),
    board: z.string().min(1).max(128).optional(),
    parentWorkItemId: uuidSchema.nullable().optional(),
    stages: stagesSchema.optional(),
    sessions: sessionsSchema.optional(),
    metadata: metadataSchema.optional(),
  })
  .refine(input => Object.keys(input).length > 0, { message: 'At least one work-item field is required' });

export const transitionBodySchema = z
  .object({
    board: z.string().max(MAX_BOARD_IDENTIFIER_LENGTH).regex(BOARD_IDENTIFIER_RE),
    stage: z.string().max(MAX_BOARD_IDENTIFIER_LENGTH).regex(BOARD_IDENTIFIER_RE),
    expectedRevision: z.number().int().min(1),
    requestId: trimmedUuidSchema,
    cause: nonEmptyTrimmed(256),
    reenter: z.unknown().optional(),
  })
  .transform(input => ({
    board: input.board,
    stage: input.stage,
    expectedRevision: input.expectedRevision,
    ingress: { type: 'human' as const, identity: input.requestId },
    cause: input.cause,
    ...(input.reenter === true ? { reenter: true } : {}),
  }));

export const startWorkItemBodySchema = z.object({
  sessionId: trimmedUuidSchema,
  threadTitle: nonEmptyTrimmed(512),
  kickoffKey: trimmedUuidSchema,
  workItem: z.object({
    id: trimmedUuidSchema,
    role: nonEmptyTrimmed(32),
    input: createWorkItemBodySchema,
  }),
});

export const automationRunStartBodySchema = z
  .object({
    requestId: trimmedUuidSchema,
    expectedRevision: z.number().int().min(1),
    // Checked against the card's board when the request arrives.
    role: nonEmptyTrimmed(32),
    skillName: nonEmptyTrimmed(128),
    arguments: nonEmptyTrimmed(4_096).optional(),
  })
  .strict();

export const metricsQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
});

const decisionStatusSchema = z.enum([
  'pending',
  'proposed',
  'dismissed',
  'superseded',
  'leased',
  'retry',
  'succeeded',
  'failed',
]);
const decisionCursorSchema = z
  .string()
  .optional()
  .transform((value, context) => {
    if (!value) return undefined;
    try {
      const decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown;
      if (
        !Array.isArray(decoded) ||
        decoded.length !== 2 ||
        typeof decoded[0] !== 'string' ||
        typeof decoded[1] !== 'string'
      ) {
        throw new Error('invalid cursor');
      }
      const createdAt = new Date(decoded[0]);
      if (Number.isNaN(createdAt.getTime()) || !new RegExp(UUID_PATTERN).test(decoded[1])) {
        throw new Error('invalid cursor');
      }
      return { createdAt, id: decoded[1] };
    } catch {
      context.addIssue({ code: 'custom', message: 'Invalid cursor' });
      return z.NEVER;
    }
  });

export const decisionQuerySchema = z.object({
  statuses: z
    .string()
    .optional()
    .transform(value => {
      if (!value) return undefined;
      const statuses = [...new Set(value.split(',').map(status => status.trim()))].filter(
        status => decisionStatusSchema.safeParse(status).success,
      ) as Array<z.infer<typeof decisionStatusSchema>>;
      return statuses.length > 0 ? statuses : undefined;
    }),
  before: decisionCursorSchema,
  limit: boundedLimitSchema(25, 50),
});

const attentionKindSchema = z.enum(['automation-failed', 'automation-proposed', 'agent-waiting']);
type AttentionKind = z.infer<typeof attentionKindSchema>;
type AttentionStreamPosition = { occurredAt: Date; id: string };
type AttentionCursorMap = Map<AttentionKind, AttentionStreamPosition | undefined>;

function parseAttentionStreamPosition(value: unknown): AttentionStreamPosition | undefined {
  if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== 'string' || typeof value[1] !== 'string') {
    return undefined;
  }
  const occurredAt = new Date(value[0]);
  if (Number.isNaN(occurredAt.getTime()) || !new RegExp(UUID_PATTERN).test(value[1])) return undefined;
  return { occurredAt, id: value[1] };
}

const attentionCursorSchema = z
  .string()
  .optional()
  .transform((value, context) => {
    if (!value) return undefined;
    try {
      const decoded: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
      if (Array.isArray(decoded)) {
        const legacy = parseAttentionStreamPosition(decoded);
        if (!legacy) throw new Error('invalid cursor');
        return new Map<AttentionKind, AttentionStreamPosition | undefined>([['automation-failed', legacy]]);
      }
      if (!decoded || typeof decoded !== 'object') throw new Error('invalid cursor');
      const cursors: AttentionCursorMap = new Map();
      for (const [kind, positionValue] of Object.entries(decoded)) {
        const parsedKind = attentionKindSchema.safeParse(kind);
        if (!parsedKind.success) throw new Error('invalid cursor');
        if (positionValue === null) {
          cursors.set(parsedKind.data, undefined);
          continue;
        }
        const position = parseAttentionStreamPosition(positionValue);
        if (!position) throw new Error('invalid cursor');
        cursors.set(parsedKind.data, position);
      }
      if (cursors.size === 0) throw new Error('invalid cursor');
      return cursors;
    } catch {
      context.addIssue({ code: 'custom', message: 'Invalid cursor' });
      return z.NEVER;
    }
  });

export const attentionQuerySchema = z.object({
  view: z.enum(['open', 'unread', 'archived']).optional().default('open'),
  kind: z.array(attentionKindSchema).optional(),
  before: attentionCursorSchema,
  limit: boundedLimitSchema(25, 50),
  search: z
    .string()
    .optional()
    .transform(value => value?.trim().toLowerCase().slice(0, 200) || undefined),
});

const attentionActionPathSchema = z
  .object({
    id: uuidSchema,
    kind: attentionKindSchema,
    sourceId: z.string().min(1).max(256),
    occurrence: z
      .string()
      .regex(/^(0|[1-9]\d*)$/)
      .transform((value, context) => {
        const occurrence = Number(value);
        if (Number.isSafeInteger(occurrence)) return occurrence;
        context.addIssue({ code: 'custom', message: 'Invalid occurrence' });
        return z.NEVER;
      }),
  })
  .refine(input => new RegExp(UUID_PATTERN).test(input.sourceId), {
    message: 'Invalid attention source id',
    path: ['sourceId'],
  });

/** Largest SKILL.md a project may save as an edit. */
export const MAX_SKILL_OVERRIDE_LENGTH = 200_000;

const skillNameSchema = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const skillPathSchema = z.object({ id: uuidSchema, name: skillNameSchema });
const skillResponseSchema = z.object({ skill: entitySchema });
/** `skill` is null when the request deleted a skill the project created. */
const skillRevertResponseSchema = z.object({ skill: entitySchema.nullable() });

/** Adds the runtime's SKILL.md validation errors, checking the frontmatter name against `directoryName` when given. */
function refineSkillContent(content: string, context: z.RefinementCtx, directoryName?: string) {
  const result = validateSkillContent({ content, directoryName });
  for (const message of result.errors) context.addIssue({ code: 'custom', message, path: ['content'] });
}

const skillContentSchema = z.string().min(1).max(MAX_SKILL_OVERRIDE_LENGTH);

/** Most files a created skill may hold besides its SKILL.md. */
export const MAX_SKILL_FILES = 50;
/** Largest total size of a created skill's files, in characters. */
export const MAX_SKILL_FILES_LENGTH = 1_000_000;

/** A created skill's file path: relative, inside `references/`, `scripts/`, or `assets/`. */
export const skillFilePathSchema = z
  .string()
  .max(512)
  .refine(
    filePath => {
      const [dir, ...rest] = filePath.split('/');
      return (
        (dir === 'references' || dir === 'scripts' || dir === 'assets') &&
        rest.length > 0 &&
        rest.every(segment => segment !== '' && segment !== '.' && segment !== '..' && !segment.includes('\\'))
      );
    },
    { message: 'File paths must be relative paths inside references/, scripts/, or assets/' },
  );

/** A created skill's files by path. A path can't be both a file and the folder of another. */
const skillFilesSchema = z
  .record(skillFilePathSchema, z.string().max(MAX_SKILL_OVERRIDE_LENGTH))
  .superRefine((files, context) => {
    const paths = Object.keys(files);
    if (paths.length > MAX_SKILL_FILES) {
      // Stop here: the request is refused anyway, and the checks below shouldn't scale with an oversized body.
      context.addIssue({ code: 'custom', message: `A skill can hold at most ${MAX_SKILL_FILES} files` });
      return;
    }
    const length = Object.values(files).reduce((total, content) => total + content.length, 0);
    if (length > MAX_SKILL_FILES_LENGTH) {
      context.addIssue({
        code: 'custom',
        message: `A skill's files can total at most ${MAX_SKILL_FILES_LENGTH} characters`,
      });
    }
    const filePaths = new Set(paths);
    const clashes = new Set<string>();
    for (const filePath of paths) {
      const segments = filePath.split('/');
      for (let depth = 1; depth < segments.length; depth++) {
        const folder = segments.slice(0, depth).join('/');
        if (filePaths.has(folder)) clashes.add(folder);
      }
    }
    for (const filePath of clashes) {
      context.addIssue({ code: 'custom', message: `"${filePath}" is both a file and a folder`, path: [filePath] });
    }
  });

export const skillOverrideBodySchema = z
  .object({ content: skillContentSchema, files: skillFilesSchema.optional() })
  .strict()
  .superRefine((input, context) => refineSkillContent(input.content, context));

/**
 * The full save request: the edited SKILL.md must load under the skill's own
 * name, exactly as the runtime validates it. `files` replaces a created skill's
 * files; leaving it out keeps them.
 */
export const skillOverrideSaveRequestSchema = skillPathSchema
  .extend({ content: skillContentSchema, files: skillFilesSchema.optional() })
  .superRefine((input, context) => refineSkillContent(input.content, context, input.name));

/** A new skill's SKILL.md must load under the name it is created with, exactly as the runtime validates it. */
export const skillCreateBodySchema = z
  .object({ name: skillNameSchema, content: skillContentSchema, files: skillFilesSchema.optional() })
  .strict()
  .superRefine((input, context) => refineSkillContent(input.content, context, input.name));

const sessionPathSchema = z.object({ sessionId: z.string().min(1).max(512) });
const sessionVisibilitySchema = z.enum(['private', 'org']);
const sessionOwnershipLockSchema = z.enum([
  'card',
  ...CHAT_PLATFORMS.map(platform => `${platform}-thread` as const),
  'side-session',
]);

/** A session row as the session routes send it. */
const userSessionSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  projectRepositoryId: z.string().nullable(),
  factoryProjectId: z.string().nullable(),
  orgId: z.string(),
  userId: z.string(),
  owner: z.object({ id: z.string(), name: z.string(), avatarUrl: z.string().optional() }).optional(),
  title: z.string().nullable(),
  visibility: sessionVisibilitySchema,
  branch: z.string(),
  baseBranch: z.string(),
  originSessionId: z.string().nullable(),
  sandboxId: z.string().nullable(),
  sandboxWorkdir: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const sessionTitleBodySchema = z.object({ title: z.string().trim().min(1) });
export const sessionVisibilityBodySchema = z.object({ visibility: sessionVisibilitySchema });
export const sessionApprovalAnswerBodySchema = z
  .object({
    decision: z.enum(['approve', 'decline']),
    reason: z.string().trim().min(1).max(1000).optional(),
    toolCallId: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
const toolCatalogResponseSchema = z.object({
  tools: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      description: z.string().nullable(),
      group: z.enum(FACTORY_TOOL_GROUPS),
      integrationId: z.string().optional(),
      integrationName: z.string().optional(),
    }),
  ),
  problem: z.string().optional(),
});

// The schema and the shared type must describe the same catalog: a field added to either fails to compile.
type SameType<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const toolCatalogSchemaMatchesType: SameType<z.infer<typeof toolCatalogResponseSchema>, FactoryToolCatalog> = true;
void toolCatalogSchemaMatchesType;

const providerListResponseSchema = z.object({
  providers: z.array(
    z.object({
      provider: z.string(),
      envVar: z.string().optional(),
      source: z.enum([
        'deployment',
        'oauth',
        'stored',
        'env',
        'none',
        'oauth-user',
        'oauth-org',
        'stored-user',
        'stored-org',
      ]),
      orgKey: z.boolean().optional(),
      userCredential: z.enum(['oauth', 'api_key']).optional(),
      userCredentialExpired: z.literal(true).optional(),
      orgCredential: z.enum(['oauth', 'api_key']).optional(),
      orgCredentialExpired: z.literal(true).optional(),
      oauth: z.object({ supported: z.literal(true), modes: z.array(z.enum(['paste-code', 'device-code'])) }).optional(),
      accounts: z
        .array(
          z.object({
            id: z.string(),
            label: z.string().optional(),
            owner: z.string().optional(),
            scope: z.enum(['user', 'org']).optional(),
            expired: z.literal(true).optional(),
          }),
        )
        .optional(),
      custom: z.literal(true).optional(),
      connectWithMastraAccount: z.literal(true).optional(),
      serverKey: z.literal(true).optional(),
    }),
  ),
  orgKeyAdmin: z.boolean().optional(),
});
const providerListSchemaMatchesType: SameType<z.infer<typeof providerListResponseSchema>, ProvidersResponse> = true;
void providerListSchemaMatchesType;

const modelListResponseSchema = z.object({
  models: z.array(
    z.object({
      id: z.string(),
      provider: z.string(),
      modelName: z.string(),
      releaseDate: z.string().optional(),
      deprecated: z.literal(true).optional(),
      hasApiKey: z.literal(true),
      reasoningOptions: z
        .array(
          z.discriminatedUnion('type', [
            z.object({ type: z.literal('effort'), values: z.array(z.string()) }),
            z.object({ type: z.literal('budget_tokens'), min: z.number().optional(), max: z.number().optional() }),
            z.object({ type: z.literal('toggle') }),
          ]),
        )
        .optional(),
      credentialLabel: z.string().optional(),
      credentialHolder: z.enum(['personal', 'organization', 'deployment']).optional(),
    }),
  ),
  fallbackModelId: z.string().nullable().optional(),
  modelPacks: modelPacksSchema.optional(),
  defaultModelPackId: z.string().nullable().optional(),
  modelSelection: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('pack'), packId: z.string() }),
      z.object({
        kind: z.literal('model'),
        modelId: z.string().optional(),
        thinkingLevel: z.enum(MODEL_THINKING_LEVELS).optional(),
      }),
    ])
    .optional(),
  modelScope: z.enum(['factory', 'user']).optional(),
  defaultModelId: z.string().nullable().optional(),
  personalThinkingLevel: z.enum(THINKING_LEVELS).nullable().optional(),
});
const modelListSchemaMatchesType: SameType<
  z.infer<typeof modelListResponseSchema>,
  // One object either way: a scope's catalog, or a session's with its model settings.
  Omit<SettingsModelCatalog & SessionModelCatalog, never>
> = true;
void modelListSchemaMatchesType;

/** The project id a settings route takes to act on a Factory's shared settings instead of the caller's own. */
const factoryIdSchema = (shared: string) =>
  z
    .string()
    .optional()
    .describe(
      `Leave out for your own ${shared}. Pass this Factory's project id, from factory_project_get, for the ${shared} the Factory's sessions use.`,
    );

const omRoleConfigSchema = z.object({
  model: z.string(),
  effectiveModelId: z.string(),
  effectiveModelSource: z.enum(['explicit', 'live-session', 'configured-default']),
  providerStatus: z.enum(['available', 'unavailable']),
});
const omConfigSchema = z.object({
  observer: omRoleConfigSchema,
  reflector: omRoleConfigSchema,
  observerModelId: z.string(),
  reflectorModelId: z.string(),
  observationThreshold: z.number(),
  reflectionThreshold: z.number(),
  observeAttachments: z.union([z.literal('auto'), z.boolean()]),
});
const omConfigSchemaMatchesType: SameType<z.infer<typeof omConfigSchema>, OMConfigInfo> = true;
void omConfigSchemaMatchesType;
const memorySettingsChangedSchema = z.object({ ok: z.literal(true), config: omConfigSchema });
const memoryFactoryIdSchema = factoryIdSchema('memory settings');

const intakeSelectionSchema = z.object({
  enabled: z.boolean().describe('Whether the service brings issues in'),
  sourceIds: z
    .array(z.string().min(1).max(1024))
    .max(200)
    .nullable()
    .describe('The source ids to sync, from factory_intake_source_list; null selects none'),
  repositoryByLinearProject: z
    .record(z.string(), z.string())
    .optional()
    .describe('Linear only: the repository (owner/name) each Linear project works in'),
});
const intakeConfigSchema = z.record(z.string(), intakeSelectionSchema);
const intakeConfigResponseSchema = z.object({ config: intakeConfigSchema });
const intakeConfigUpdateSchema = z.record(
  z.string(),
  intakeSelectionSchema.extend({
    sourceIds: intakeSelectionSchema.shape.sourceIds
      .optional()
      .describe('The source ids to sync, from factory_intake_source_list; null or left out selects none'),
  }),
);

const intakeFactoryProjectIdSchema = z
  .string()
  .min(1)
  .max(256)
  .describe("This Factory's project id, from factory_project_get");
const intakeBindingSchema = z.object({
  integrationId: z.string(),
  sourceId: z.string(),
  factoryProjectId: z.string(),
  labels: z.array(z.string()).nullable(),
  createdAt: z.string(),
  approvedAt: z.string().nullable(),
});
const intakeBindingsResponseSchema = z.object({ bindings: z.array(intakeBindingSchema) });
const intakeBindingSourceSchema = {
  integrationId: z.string().min(1).max(256).describe('The service, such as linear, jira or github'),
  sourceId: z.string().min(1).max(1024).describe('The source id, from factory_intake_source_list'),
};

const intakeFailuresSchema = z
  .array(z.object({ integrationId: z.string(), message: z.string() }))
  .describe("Services that couldn't be read; the rest still answered");

export const FACTORY_ROUTE_CONTRACTS = {
  projectList: {
    method: 'GET',
    path: '/web/factory/projects',
    description: 'List Factory projects for the current organization, each with its linked repositories',
    responseSchema: z.object({ projects: z.array(projectListItemSchema) }),
  },
  projectCreate: {
    method: 'POST',
    path: '/web/factory/projects',
    description:
      'Create a Factory project. Creating a second project in an organization is deprecated: each organization will have one Factory project.',
    bodySchema: createProjectBodySchema,
    responseSchema: projectResponseSchema,
  },
  projectGet: {
    method: 'GET',
    path: '/web/factory/projects/:id',
    description: 'Get a Factory project',
    pathSchema: projectPathSchema,
    responseSchema: projectResponseSchema,
  },
  projectUpdate: {
    method: 'PATCH',
    path: '/web/factory/projects/:id',
    description: 'Update a Factory project',
    pathSchema: projectPathSchema,
    bodySchema: updateProjectBodySchema,
    responseSchema: projectResponseSchema,
  },
  projectEnvironmentGet: {
    method: 'GET',
    path: '/web/factory/projects/:id/environment',
    description: 'Get the sandbox environment of a Factory project: provider settings and its repositories in order',
    pathSchema: projectPathSchema,
    responseSchema: projectEnvironmentResponseSchema,
  },
  projectEnvironmentUpdate: {
    method: 'PATCH',
    path: '/web/factory/projects/:id/environment',
    description: 'Update the sandbox environment of a Factory project: provider settings, repository order and setup',
    pathSchema: projectPathSchema,
    bodySchema: updateProjectEnvironmentBodySchema,
    responseSchema: projectEnvironmentResponseSchema,
  },
  projectEnvironmentBuild: {
    method: 'POST',
    path: '/web/factory/projects/:id/environment/build',
    description: 'Build the sandbox environment template of a Factory project now',
    pathSchema: projectPathSchema,
    responseSchema: environmentBuildStartResponseSchema,
  },
  projectEnvironmentBuilds: {
    method: 'GET',
    path: '/web/factory/projects/:id/environment/builds',
    description:
      'List the environment template builds of a Factory project, newest first, when the provider keeps history',
    pathSchema: projectPathSchema,
    responseSchema: environmentBuildsResponseSchema,
  },
  projectEnvironmentBuildGet: {
    method: 'GET',
    path: '/web/factory/projects/:id/environment/builds/:buildId',
    description:
      'Get the live status of one environment template build of a Factory project, and one page of its log from `logsOffset`',
    pathSchema: buildPathSchema,
    querySchema: environmentBuildQuerySchema,
    responseSchema: environmentBuildResponseSchema,
  },
  projectSandboxEnvsList: {
    method: 'GET',
    path: '/web/factory/projects/:id/sandbox-envs',
    description:
      'List the sandbox environment variables of a Factory project: names and where they apply, never values',
    pathSchema: projectPathSchema,
    responseSchema: sandboxEnvsListResponseSchema,
  },
  projectSandboxEnvSet: {
    method: 'PUT',
    path: '/web/factory/projects/:id/sandbox-envs/:name',
    description: 'Create or replace a sandbox environment variable of a Factory project',
    pathSchema: sandboxEnvPathSchema,
    bodySchema: sandboxEnvSetBodySchema,
    responseSchema: sandboxEnvResponseSchema,
  },
  projectSandboxEnvUpdate: {
    method: 'PATCH',
    path: '/web/factory/projects/:id/sandbox-envs/:name',
    description: 'Change where a sandbox environment variable of a Factory project applies',
    pathSchema: sandboxEnvPathSchema,
    bodySchema: sandboxEnvUpdateBodySchema,
    responseSchema: sandboxEnvResponseSchema,
  },
  projectSandboxEnvDelete: {
    method: 'DELETE',
    path: '/web/factory/projects/:id/sandbox-envs/:name',
    description: 'Delete a sandbox environment variable of a Factory project',
    pathSchema: sandboxEnvPathSchema,
    responseSchema: z.null(),
  },
  projectDelete: {
    method: 'DELETE',
    path: '/web/factory/projects/:id',
    description: 'Delete a Factory project',
    pathSchema: projectPathSchema,
    responseSchema: z.null(),
  },
  metricsGet: {
    method: 'GET',
    path: '/web/factory/projects/:id/metrics',
    description: 'Get Factory project metrics',
    pathSchema: projectPathSchema,
    querySchema: metricsQuerySchema,
    responseSchema: z.object({ metrics: entitySchema }),
  },
  healthThresholdsGet: {
    method: 'GET',
    path: '/web/factory/projects/:id/health/thresholds',
    description: 'Get queue-health thresholds',
    pathSchema: projectPathSchema,
    responseSchema: z.object({ thresholds: z.array(z.number().finite()) }),
  },
  boardCatalog: {
    method: 'GET',
    path: '/web/factory/projects/:id/boards',
    description: 'List installed Factory boards',
    pathSchema: projectPathSchema,
    responseSchema: boardCatalogResponseSchema,
  },
  boardGet: {
    method: 'GET',
    path: '/web/factory/projects/:id/boards/:boardKey',
    description: "Get a project board's definition",
    pathSchema: boardPathSchema,
    responseSchema: storedBoardResponseSchema,
  },
  boardPhases: {
    method: 'GET',
    path: '/web/factory/projects/:id/boards/:boardKey/phases',
    description: 'List the cards under each phase of a board view, in order, with how many match',
    pathSchema: boardPathSchema,
    querySchema: boardPhasesQuerySchema,
    responseSchema: boardPhasesResponseSchema,
  },
  boardCreate: {
    method: 'POST',
    path: '/web/factory/projects/:id/boards',
    description: 'Create a board in a Factory project',
    pathSchema: projectPathSchema,
    bodySchema: storedBoardInputSchema,
    responseSchema: storedBoardResponseSchema,
  },
  boardReplace: {
    method: 'PATCH',
    path: '/web/factory/projects/:id/boards/:boardKey',
    description: "Replace a project board's definition",
    pathSchema: boardPathSchema,
    bodySchema: replaceBoardBodySchema,
    responseSchema: storedBoardResponseSchema,
  },
  boardReset: {
    method: 'POST',
    path: '/web/factory/projects/:id/boards/:boardKey/reset',
    description: 'Reset a built-in or app board to its code definition',
    pathSchema: boardPathSchema,
    bodySchema: boardResetBodySchema,
    responseSchema: storedBoardResponseSchema,
  },
  boardDelete: {
    method: 'DELETE',
    path: '/web/factory/projects/:id/boards/:boardKey',
    description: 'Delete a board from a Factory project',
    pathSchema: boardPathSchema,
    querySchema: boardDeleteQuerySchema,
    responseSchema: z.null(),
  },
  intakeRouteList: {
    method: 'GET',
    path: '/web/factory/projects/:id/intake-routes',
    description: "List a Factory project's intake routes in evaluation order",
    pathSchema: projectPathSchema,
    querySchema: intakeRouteListQuerySchema,
    responseSchema: intakeRouteListResponseSchema,
  },
  intakeRouteGet: {
    method: 'GET',
    path: '/web/factory/projects/:id/intake-routes/:routeId',
    description: 'Get a Factory intake route',
    pathSchema: intakeRoutePathSchema,
    responseSchema: intakeRouteResponseSchema,
  },
  intakeRouteCreate: {
    method: 'POST',
    path: '/web/factory/projects/:id/intake-routes',
    description:
      'Add an intake route to a Factory project, after its routes; a route that places new cards goes ahead of the first route that takes every new card',
    pathSchema: projectPathSchema,
    bodySchema: intakeRouteInputSchema,
    responseSchema: intakeRouteResponseSchema,
  },
  intakeRouteUpdate: {
    method: 'PATCH',
    path: '/web/factory/projects/:id/intake-routes/:routeId',
    description: 'Change a Factory intake route',
    pathSchema: intakeRoutePathSchema,
    bodySchema: intakeRoutePatchSchema,
    responseSchema: intakeRouteResponseSchema,
  },
  intakeRouteDelete: {
    method: 'DELETE',
    path: '/web/factory/projects/:id/intake-routes/:routeId',
    description: 'Delete a Factory intake route',
    pathSchema: intakeRoutePathSchema,
    querySchema: boardDeleteQuerySchema,
    responseSchema: z.null(),
  },
  intakeRouteReroutePreview: {
    method: 'GET',
    path: '/web/factory/projects/:id/intake-routes/reroute',
    description: "Untouched cards the project's intake routes would now file on a different board",
    pathSchema: projectPathSchema,
    responseSchema: intakeRerouteResponseSchema,
  },
  intakeRouteRerouteApply: {
    method: 'POST',
    path: '/web/factory/projects/:id/intake-routes/reroute',
    description: "Move untouched cards to the start of the board the project's intake routes now file them on",
    pathSchema: projectPathSchema,
    responseSchema: intakeRerouteApplyResponseSchema,
  },
  intakeRouteReorder: {
    method: 'POST',
    path: '/web/factory/projects/:id/intake-routes/reorder',
    description: "Reorder a Factory project's intake routes",
    pathSchema: projectPathSchema,
    bodySchema: intakeRouteReorderBodySchema,
    responseSchema: intakeRouteListResponseSchema,
  },
  intakeOrderGet: {
    method: 'GET',
    path: '/web/factory/projects/:id/intake-order',
    description: "The order a Factory project's boards are asked to take a new item",
    pathSchema: projectPathSchema,
    responseSchema: intakeOrderResponseSchema,
  },
  intakeOrderUpdate: {
    method: 'PUT',
    path: '/web/factory/projects/:id/intake-order',
    description: "Set the order a Factory project's boards are asked to take a new item",
    pathSchema: projectPathSchema,
    bodySchema: intakeOrderBodySchema,
    responseSchema: intakeOrderResponseSchema,
  },
  intakeNotRoutedList: {
    method: 'GET',
    path: '/web/factory/projects/:id/intake/not-routed',
    description: "Items no board's intake rules took, oldest first, a page at a time",
    pathSchema: projectPathSchema,
    querySchema: intakeNotRoutedQuerySchema,
    responseSchema: intakeNotRoutedResponseSchema,
  },
  intakeRouteAgain: {
    method: 'POST',
    path: '/web/factory/projects/:id/intake/not-routed/:decisionId/route-again',
    description: 'Run intake again for an item no board took, filing it where the rules now say',
    pathSchema: intakeDecisionPathSchema,
    responseSchema: intakeRouteAgainResponseSchema,
  },
  intakeSkippedList: {
    method: 'GET',
    path: '/web/factory/projects/:id/intake/skipped',
    description: 'How often each card-move rule was skipped in the last 30 days, with its newest skip',
    pathSchema: projectPathSchema,
    responseSchema: intakeSkippedResponseSchema,
  },
  intakeDryRun: {
    method: 'POST',
    path: '/web/factory/projects/:id/intake/dry-run',
    description:
      "Run a Factory project's intake rules, saved or unsaved, over its newest 200 items without filing anything",
    pathSchema: projectPathSchema,
    bodySchema: intakeDryRunBodySchema,
    responseSchema: intakeDryRunResponseSchema,
  },
  intakeTest: {
    method: 'POST',
    path: '/web/factory/projects/:id/intake/test',
    description: 'Show where intake would file one item, and what every rule answered, without filing it',
    pathSchema: projectPathSchema,
    bodySchema: intakeTestBodySchema,
    responseSchema: intakeTestResponseSchema,
  },
  workItemList: {
    method: 'GET',
    path: '/web/factory/projects/:id/work-items',
    description: 'List Factory work items',
    pathSchema: projectPathSchema,
    querySchema: workItemListQuerySchema,
    responseSchema: workItemListResponseSchema,
  },
  workItemStarters: {
    method: 'GET',
    path: '/web/factory/projects/:id/work-items/starters',
    description: 'Count the cards behind each new-session starter on the default board',
    pathSchema: projectPathSchema,
    responseSchema: workItemStartersResponseSchema,
  },
  workItemRunState: {
    method: 'GET',
    path: '/web/factory/projects/:id/work-items/:workItemId/run-state',
    description:
      "Show what a card is doing as its board's engine recorded it: phase, step state, probes, attempts, last outcome and why it needs attention",
    pathSchema: transitionPathSchema,
    responseSchema: workItemRunStateResponseSchema,
  },
  workItemActivity: {
    method: 'GET',
    path: '/web/factory/projects/:id/work-items/activity',
    description: 'List when cards were created and completed since an instant',
    pathSchema: projectPathSchema,
    querySchema: workItemActivityQuerySchema,
    responseSchema: workItemActivityResponseSchema,
  },
  workItemFilterOptions: {
    method: 'GET',
    path: '/web/factory/projects/:id/work-items/filter-options',
    description: 'List the labels and people the cards of a project can be filtered by',
    pathSchema: projectPathSchema,
    responseSchema: workItemFilterOptionsResponseSchema,
  },
  sessionRows: {
    method: 'GET',
    path: '/web/factory/projects/:id/session-rows',
    description: "List the sidebar's session rows of a view, grouped and in order, with how many match",
    pathSchema: projectPathSchema,
    querySchema: sessionRowsQuerySchema,
    responseSchema: sessionRowsResponseSchema,
  },
  sessionActivity: {
    method: 'GET',
    path: '/web/factory/projects/:id/session-activity',
    description: "List which of a project's sessions are running or waiting on a person, and each card's status",
    pathSchema: projectPathSchema,
    responseSchema: sessionActivityResponseSchema,
  },
  workItemCreate: {
    method: 'POST',
    path: '/web/factory/projects/:id/work-items',
    description: 'Create a work item in Intake',
    pathSchema: projectPathSchema,
    bodySchema: createWorkItemBodySchema,
    responseSchema: workItemResponseSchema,
  },
  workItemUpdate: {
    method: 'PATCH',
    path: '/web/factory/work-items/:id',
    description: 'Update non-stage work-item fields',
    pathSchema: workItemPathSchema,
    bodySchema: updateWorkItemBodySchema,
    responseSchema: workItemResponseSchema,
  },
  workItemDelete: {
    method: 'DELETE',
    path: '/web/factory/work-items/:id',
    description: 'Delete a Factory work item',
    pathSchema: workItemPathSchema,
    responseSchema: z.object({ ok: z.literal(true) }),
  },
  workItemTransition: {
    method: 'POST',
    path: '/web/factory/projects/:id/work-items/:workItemId/transition',
    description:
      "Transition a work item with its expected revision; naming a board other than the card's moves it to that board's phase. Answers 202 with an inputId when the board's engine settles the move later; the project's feed-events stream then carries a `move` frame for that inputId",
    pathSchema: transitionPathSchema,
    bodySchema: transitionBodySchema,
    responseSchema: entitySchema,
  },
  workItemWorkingPullRequest: {
    method: 'PUT',
    path: '/web/factory/projects/:id/work-items/:workItemId/working-pull-request',
    description:
      "Make one of the pull requests linked to a card the one its sessions work on. The only way an outside author's pull request becomes a card's working pull request.",
    pathSchema: transitionPathSchema,
    bodySchema: z.object({
      pullRequest: z.number().int().positive(),
      expectedRevision: z.number().int().nonnegative(),
    }),
    responseSchema: workItemResponseSchema,
  },
  workItemSessionRepository: {
    method: 'GET',
    path: '/web/factory/projects/:id/work-items/:workItemId/session-repository',
    description: "The repository a session on the card is filed under, resolved as the card's runs resolve it",
    pathSchema: transitionPathSchema,
    responseSchema: workItemSessionRepositoryResponseSchema,
  },
  workItemStart: {
    method: 'POST',
    path: '/web/factory/projects/:id/runs/start',
    description: 'Explicitly start a Factory work-item run',
    pathSchema: projectPathSchema,
    bodySchema: startWorkItemBodySchema,
    responseSchema: entitySchema,
  },
  workItemAutomationRun: {
    method: 'POST',
    path: '/web/factory/projects/:id/work-items/:workItemId/automation-runs',
    description: 'Enqueue an idempotent deferred skill dispatch for a trusted external orchestrator',
    pathSchema: transitionPathSchema,
    bodySchema: automationRunStartBodySchema,
    responseSchema: entitySchema,
  },
  decisionList: {
    method: 'GET',
    path: '/web/factory/projects/:id/decisions',
    description: 'List Factory decisions',
    pathSchema: projectPathSchema,
    querySchema: decisionQuerySchema,
    responseSchema: decisionListResponseSchema,
  },
  runQueue: {
    method: 'GET',
    path: '/web/factory/projects/:id/run-queue',
    description:
      "List the project's automated runs waiting for a run slot, oldest first, and the runs holding one. The cap is per server process; manual starts are claimed ahead of this queue.",
    pathSchema: projectPathSchema,
    responseSchema: runQueueResponseSchema,
  },
  decisionApprove: {
    method: 'POST',
    path: '/web/factory/projects/:id/decisions/:decisionId/approve',
    description: 'Approve a proposed Factory decision',
    pathSchema: projectDecisionPathSchema,
    responseSchema: decisionResponseSchema,
  },
  decisionDismiss: {
    method: 'POST',
    path: '/web/factory/projects/:id/decisions/:decisionId/dismiss',
    description: 'Dismiss a proposed Factory decision',
    pathSchema: projectDecisionPathSchema,
    responseSchema: decisionResponseSchema,
  },
  decisionRetry: {
    method: 'POST',
    path: '/web/factory/projects/:id/decisions/:decisionId/retry',
    description: 'Retry a failed retryable Factory decision',
    pathSchema: projectDecisionPathSchema,
    responseSchema: decisionResponseSchema,
  },
  attentionList: {
    method: 'GET',
    path: '/web/factory/projects/:id/attention',
    description: 'List the Factory attention inbox',
    pathSchema: projectPathSchema,
    querySchema: attentionQuerySchema,
    responseSchema: z.object({
      items: z.array(entitySchema),
      kinds: z.record(
        attentionKindSchema,
        z.object({
          open: z.number(),
          unread: z.number(),
          latest: z.object({ key: z.string(), at: z.string(), unread: z.boolean() }).nullable(),
        }),
      ),
      hasMore: z.boolean(),
      nextCursor: z.string().optional(),
    }),
  },
  attentionReadAll: {
    method: 'POST',
    path: '/web/factory/projects/:id/attention/read-all',
    description: 'Mark all Factory attention as read',
    pathSchema: projectPathSchema,
    querySchema: z.object({ before: attentionCursorSchema }),
    responseSchema: z.object({ ok: z.literal(true), hasMore: z.boolean(), nextCursor: z.string().optional() }),
  },
  attentionRead: {
    method: 'POST',
    path: '/web/factory/projects/:id/attention/:kind/:sourceId/:occurrence/read',
    description: 'Mark a Factory attention receipt as read',
    pathSchema: attentionActionPathSchema,
    responseSchema: z.object({ receipt: entitySchema }),
  },
  attentionArchive: {
    method: 'POST',
    path: '/web/factory/projects/:id/attention/:kind/:sourceId/:occurrence/archive',
    description: 'Archive a Factory attention receipt',
    pathSchema: attentionActionPathSchema,
    responseSchema: z.object({ receipt: entitySchema }),
  },
  attentionRestore: {
    method: 'POST',
    path: '/web/factory/projects/:id/attention/:kind/:sourceId/:occurrence/restore',
    description: 'Restore an archived Factory attention receipt',
    pathSchema: attentionActionPathSchema,
    responseSchema: z.object({ receipt: entitySchema }),
  },
  skillList: {
    method: 'GET',
    path: '/web/factory/skills',
    description: "List Factory skills, with a project's edits when a project is given",
    querySchema: z.object({ projectId: uuidSchema.optional() }),
    responseSchema: z.object({ skills: z.array(entitySchema), canEdit: z.boolean().optional() }),
  },
  skillCreate: {
    method: 'POST',
    path: '/web/factory/projects/:id/skills',
    description: 'Create a skill for one Factory project',
    pathSchema: projectPathSchema,
    bodySchema: skillCreateBodySchema,
    responseSchema: skillResponseSchema,
  },
  skillOverrideSave: {
    method: 'PUT',
    path: '/web/factory/projects/:id/skills/:name',
    description: "Save a project's SKILL.md for a Factory skill: an edit of an app skill, or a skill it created",
    pathSchema: skillPathSchema,
    bodySchema: skillOverrideBodySchema,
    responseSchema: skillResponseSchema,
  },
  skillOverrideRevert: {
    method: 'DELETE',
    path: '/web/factory/projects/:id/skills/:name',
    description:
      "Revert a project's edited Factory skill to its original SKILL.md, or delete a skill the project created",
    pathSchema: skillPathSchema,
    responseSchema: skillRevertResponseSchema,
  },
  sessionList: {
    method: 'GET',
    path: '/web/factory/projects/:id/sessions',
    description: "List a project's sessions you can see, with the cards each one follows",
    pathSchema: projectPathSchema,
    responseSchema: z.object({
      sessions: z.array(userSessionSchema.extend({ followedWorkItemIds: z.array(z.string()) })),
    }),
  },
  sessionGet: {
    method: 'GET',
    path: '/web/user-sessions/:sessionId',
    description: 'Show a session you can see, the memory resource it runs on, and what you may do with it',
    pathSchema: sessionPathSchema,
    responseSchema: z.object({
      session: userSessionSchema.extend({
        resourceId: z.string(),
        capabilities: z.object({
          recreateSandbox: z.boolean(),
          restartSandbox: z.boolean(),
          takeOwnership: z.boolean(),
          switchModel: z.boolean(),
          ownershipLock: sessionOwnershipLockSchema.optional(),
        }),
      }),
    }),
  },
  sessionTitleUpdate: {
    method: 'PUT',
    path: '/web/user-sessions/:sessionId/title',
    description: 'Rename a session you own; automatic naming leaves the title alone after',
    pathSchema: sessionPathSchema,
    bodySchema: sessionTitleBodySchema,
    responseSchema: z.object({ title: z.string() }),
  },
  sessionTitleGenerate: {
    method: 'POST',
    path: '/web/user-sessions/:sessionId/title',
    description: 'Have a model name a session you own from its conversation',
    pathSchema: sessionPathSchema,
    responseSchema: z.object({ title: z.string() }),
  },
  sessionVisibilityUpdate: {
    method: 'PUT',
    path: '/web/user-sessions/:sessionId/visibility',
    description:
      'Share a session you own with the Factory (`org`) or make it yours alone (`private`); runs and Slack or Discord sessions keep theirs',
    pathSchema: sessionPathSchema,
    bodySchema: sessionVisibilityBodySchema,
    responseSchema: z.object({ session: userSessionSchema }),
  },
  sessionDelete: {
    method: 'DELETE',
    path: '/web/user-sessions/:sessionId',
    description: 'Delete a session you own and its sandbox. Its stored conversation is kept',
    pathSchema: sessionPathSchema,
    responseSchema: z.object({ removed: z.literal(true) }),
  },
  sessionSandboxStart: {
    method: 'POST',
    path: '/web/user-sessions/:sessionId/sandbox/start',
    description: "Start a session's sandbox without sending it a message; the owner or an org admin may",
    pathSchema: sessionPathSchema,
    responseSchema: z.object({ started: z.literal(true) }),
  },
  sessionSandboxRestart: {
    method: 'POST',
    path: '/web/user-sessions/:sessionId/sandbox/restart',
    description: "Reboot a session's sandbox keeping its files, stopping any run first; the owner or an org admin may",
    pathSchema: sessionPathSchema,
    responseSchema: z.object({ restarted: z.boolean(), recreated: z.boolean(), aborted: z.boolean() }),
  },
  sessionSandboxRecreate: {
    method: 'POST',
    path: '/web/user-sessions/:sessionId/sandbox/recreate',
    description:
      "Replace a session's sandbox with a fresh one, losing its files, stopping any run first; the owner or an org admin may",
    pathSchema: sessionPathSchema,
    responseSchema: z.object({ recreated: z.literal(true), aborted: z.boolean() }),
  },
  sessionApprovalAnswer: {
    method: 'POST',
    path: '/web/user-sessions/:sessionId/parked-approval',
    description:
      'Approve or decline the tool call a session waits on; its owner, an org admin, or someone following its card may',
    pathSchema: sessionPathSchema,
    bodySchema: sessionApprovalAnswerBodySchema,
    responseSchema: z.object({
      answered: z.enum(['approve', 'decline']),
      sessionId: z.string(),
      toolCallId: z.string(),
      toolName: z.string(),
    }),
  },
  toolCatalog: {
    method: 'GET',
    path: '/web/factory/tools',
    description:
      'List every tool Factory sessions get, with the ids board phases use to grant them, and why any are missing',
    responseSchema: toolCatalogResponseSchema,
  },
  defaultModelGet: {
    method: 'GET',
    path: '/web/config/default-model',
    description: 'Get your own default model and model packs, which your new sessions start on',
    responseSchema: personalModelDefaultsResponseSchema,
  },
  defaultModelUpdate: {
    method: 'PUT',
    path: '/web/config/default-model',
    description: 'Set the model your own new sessions start on',
    bodySchema: z.object({ modelId: modelIdSchema }),
    responseSchema: z.object({ ok: z.literal(true), modelId: z.string() }),
  },
  modelPacksUpdate: {
    method: 'PUT',
    path: '/web/config/model-packs',
    description: 'Replace your own model packs and pick which one your new sessions start on',
    bodySchema: modelPackSetSchema,
    responseSchema: personalModelDefaultsResponseSchema,
  },
  providerList: {
    method: 'GET',
    path: '/web/config/providers',
    description:
      'List model providers and where your credential for each comes from: your own, your organization, or the server',
    responseSchema: providerListResponseSchema,
  },
  modelList: {
    method: 'GET',
    path: '/web/config/models',
    description:
      "List the models you can run, by the id a default model or model pack takes. Pass this Factory's project id, from factory_project_get, as factoryId to list what its sessions can run instead",
    querySchema: z.object({
      factoryId: z
        .string()
        .optional()
        .describe(
          "Leave out for the models your own credentials reach. Pass this Factory's project id, from factory_project_get, for the models its sessions run on.",
        ),
      scope: z.enum(['org', 'user']).optional(),
      resourceId: z.string().optional(),
      threadId: z.string().optional(),
      sessionId: z.string().optional(),
    }),
    responseSchema: modelListResponseSchema,
  },
  memorySettingsGet: {
    method: 'GET',
    path: '/web/config/om',
    description:
      "Get memory settings: the observer and reflector models that note and condense long conversations, when they run, and whether they read attachments. Yours unless factoryId names this Factory's shared settings",
    querySchema: z.object({ factoryId: memoryFactoryIdSchema }),
    responseSchema: z.object({ config: omConfigSchema }),
  },
  memoryModelUpdate: {
    method: 'PUT',
    path: '/web/config/om/:role/model',
    description:
      "Set the observer or reflector memory model, or 'auto' to follow the session's model. Yours unless factoryId names this Factory's shared settings, which only organization admins change",
    pathSchema: z.object({ role: z.enum(['observer', 'reflector']) }),
    bodySchema: z.object({
      modelId: z.string().trim().min(1).describe("A model id from factory_model_list, or 'auto'."),
      factoryId: memoryFactoryIdSchema,
    }),
    responseSchema: memorySettingsChangedSchema,
  },
  memoryThresholdsUpdate: {
    method: 'PUT',
    path: '/web/config/om/thresholds',
    description:
      "Set how many tokens of conversation memory observes and reflects after. Yours unless factoryId names this Factory's shared settings, which only organization admins change",
    bodySchema: z
      .object({
        observationThreshold: z.number().int().min(MIN_OBSERVATION_THRESHOLD).optional(),
        reflectionThreshold: z.number().int().positive().optional(),
        factoryId: memoryFactoryIdSchema,
      })
      .refine(body => body.observationThreshold !== undefined || body.reflectionThreshold !== undefined, {
        message: 'Provide observationThreshold and/or reflectionThreshold',
      }),
    responseSchema: memorySettingsChangedSchema,
  },
  memoryAttachmentsUpdate: {
    method: 'PUT',
    path: '/web/config/om/observe-attachments',
    description:
      "Set whether memory reads files and images in a conversation: 'auto', true or false. Yours unless factoryId names this Factory's shared settings, which only organization admins change",
    bodySchema: z.object({ value: z.union([z.literal('auto'), z.boolean()]), factoryId: memoryFactoryIdSchema }),
    responseSchema: memorySettingsChangedSchema,
  },
  intakeConfigGet: {
    method: 'GET',
    path: '/web/intake/config',
    description:
      "Get the organization's intake config: for each service, whether it brings issues in and which of its sources it syncs",
    responseSchema: intakeConfigResponseSchema,
  },
  intakeConfigUpdate: {
    method: 'PUT',
    path: '/web/intake/config',
    description:
      'Choose which sources each named service syncs: a service you name syncs exactly the sources you list, and services you leave out keep theirs. Organization admins only',
    bodySchema: intakeConfigUpdateSchema,
    responseSchema: intakeConfigResponseSchema,
  },
  intakeBindingList: {
    method: 'GET',
    path: '/web/intake/bindings',
    description: 'List which Factory project each synced source feeds, with the labels it takes',
    responseSchema: intakeBindingsResponseSchema,
  },
  intakeBindingSet: {
    method: 'PUT',
    path: '/web/intake/bindings',
    description:
      'Make a synced source feed a Factory project. To stop it, pass factoryProjectId null, except for Jira and Mastra Alerts: they share a source between Factories by labels, so stop one with factory_intake_binding_delete. Organization admins only',
    bodySchema: z.object({
      ...intakeBindingSourceSchema,
      factoryProjectId: intakeFactoryProjectIdSchema.nullable(),
      labels: z
        .array(z.string().max(255))
        .max(50)
        .nullable()
        .optional()
        .describe(
          'Jira and Mastra Alerts only: the labels whose items this Factory takes; null takes all, leaving it out keeps the filter',
        ),
    }),
    responseSchema: intakeBindingsResponseSchema,
  },
  intakeBindingDelete: {
    method: 'DELETE',
    path: '/web/intake/bindings',
    description:
      "Stop a source feeding one Factory project, leaving its other Factories' bindings. Organization admins only",
    querySchema: z.object({ ...intakeBindingSourceSchema, factoryProjectId: intakeFactoryProjectIdSchema }),
    responseSchema: intakeBindingsResponseSchema,
  },
  intakeSourceList: {
    method: 'GET',
    path: '/web/intake/sources',
    description:
      'List the sources each connected service offers, such as Linear teams or GitHub repositories, by the id intake config and bindings take',
    querySchema: z.object({
      integrationId: z.string().optional().describe('Only this service, such as linear'),
    }),
    responseSchema: z.object({
      sources: z.array(
        z.object({
          integrationId: z.string(),
          id: z.string(),
          name: z.string(),
          type: z.string(),
          metadata: z.record(z.string(), z.unknown()).optional(),
        }),
      ),
      failures: intakeFailuresSchema,
    }),
  },
  intakeItemList: {
    method: 'GET',
    path: '/web/intake/items',
    description: 'List the issues in the synced sources, a page per call; pass nextCursor back for the next page',
    querySchema: z.object({ cursor: z.string().optional().describe('nextCursor from the previous page') }),
    responseSchema: z.object({
      items: z.array(
        z.object({
          integrationId: z.string(),
          sourceId: z.string(),
          title: z.string(),
          status: z.string().optional(),
          labels: z.array(z.string()).optional(),
          assignee: z.string().nullable().optional(),
          createdAt: z.string().optional(),
          updatedAt: z.string().optional(),
          metadata: z.record(z.string(), z.unknown()).optional(),
          externalSource: z.object({
            integrationId: z.string(),
            type: z.string(),
            externalId: z.string(),
            url: z.string().optional(),
          }),
        }),
      ),
      nextCursor: z.string().nullable(),
      failures: intakeFailuresSchema,
    }),
  },
} as const satisfies Record<string, FactoryRouteContract>;

export type FactoryRouteContractKey = keyof typeof FACTORY_ROUTE_CONTRACTS;
