import { z } from 'zod/v4';
import { paginationInfoSchema, createPagePaginationSchema } from './common';

// ============================================================================
// JSON Schema Types (for inputSchema/groundTruthSchema fields)
// ============================================================================

// JSON Schema type (simplified for storage - full spec too complex)
const jsonSchemaObject: z.ZodType<Record<string, unknown>> = z.lazy(() => z.record(z.string(), z.unknown()));

// JSON Schema field (object or null to disable)
const jsonSchemaField = z.union([jsonSchemaObject, z.null()]).optional();

// ============================================================================
// Trajectory Expectation Schema (2 levels deep, children at level 2 use z.unknown())
// ============================================================================

// Shared base fields for expected steps (level 2 — children typed as z.unknown())
const expectedStepBase = {
  name: z.string().describe('Step name to match'),
  durationMs: z.number().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  children: z.unknown().optional().describe('Nested trajectory expectation (untyped at this depth)'),
};

// Typed step variants keyed by stepType
const expectedToolCallStepSchema = z.object({
  ...expectedStepBase,
  stepType: z.literal('tool_call'),
  toolArgs: z.record(z.string(), z.unknown()).optional(),
  toolResult: z.unknown().optional(),
  success: z.boolean().optional(),
});

const expectedMcpToolCallStepSchema = z.object({
  ...expectedStepBase,
  stepType: z.literal('mcp_tool_call'),
  toolArgs: z.record(z.string(), z.unknown()).optional(),
  toolResult: z.unknown().optional(),
  mcpServer: z.string().optional(),
  success: z.boolean().optional(),
});

const expectedModelGenerationStepSchema = z.object({
  ...expectedStepBase,
  stepType: z.literal('model_generation'),
  modelId: z.string().optional(),
  promptTokens: z.number().optional(),
  completionTokens: z.number().optional(),
  finishReason: z.string().optional(),
});

const expectedAgentRunStepSchema = z.object({
  ...expectedStepBase,
  stepType: z.literal('agent_run'),
  agentId: z.string().optional(),
});

const expectedWorkflowStepStepSchema = z.object({
  ...expectedStepBase,
  stepType: z.literal('workflow_step'),
  stepId: z.string().optional(),
  status: z.string().optional(),
  output: z.record(z.string(), z.unknown()).optional(),
});

const expectedWorkflowRunStepSchema = z.object({
  ...expectedStepBase,
  stepType: z.literal('workflow_run'),
  workflowId: z.string().optional(),
  status: z.string().optional(),
});

const expectedWorkflowConditionalStepSchema = z.object({
  ...expectedStepBase,
  stepType: z.literal('workflow_conditional'),
  conditionCount: z.number().optional(),
  selectedSteps: z.array(z.string()).optional(),
});

const expectedWorkflowParallelStepSchema = z.object({
  ...expectedStepBase,
  stepType: z.literal('workflow_parallel'),
  branchCount: z.number().optional(),
  parallelSteps: z.array(z.string()).optional(),
});

const expectedWorkflowLoopStepSchema = z.object({
  ...expectedStepBase,
  stepType: z.literal('workflow_loop'),
  loopType: z.string().optional(),
  totalIterations: z.number().optional(),
});

const expectedWorkflowSleepStepSchema = z.object({
  ...expectedStepBase,
  stepType: z.literal('workflow_sleep'),
  sleepDurationMs: z.number().optional(),
  sleepType: z.string().optional(),
});

const expectedWorkflowWaitEventStepSchema = z.object({
  ...expectedStepBase,
  stepType: z.literal('workflow_wait_event'),
  eventName: z.string().optional(),
  eventReceived: z.boolean().optional(),
});

const expectedProcessorRunStepSchema = z.object({
  ...expectedStepBase,
  stepType: z.literal('processor_run'),
  processorId: z.string().optional(),
});

// Generic step (no stepType — matches by name only)
const expectedGenericStepSchema = z.object({
  ...expectedStepBase,
  stepType: z.undefined().optional(),
});

// Union of all expected step types
const expectedStepSchema = z.union([
  z.discriminatedUnion('stepType', [
    expectedToolCallStepSchema,
    expectedMcpToolCallStepSchema,
    expectedModelGenerationStepSchema,
    expectedAgentRunStepSchema,
    expectedWorkflowStepStepSchema,
    expectedWorkflowRunStepSchema,
    expectedWorkflowConditionalStepSchema,
    expectedWorkflowParallelStepSchema,
    expectedWorkflowLoopStepSchema,
    expectedWorkflowSleepStepSchema,
    expectedWorkflowWaitEventStepSchema,
    expectedProcessorRunStepSchema,
  ]),
  expectedGenericStepSchema,
]);

// Full TrajectoryExpectation schema
const trajectoryExpectationSchema = z
  .object({
    // Accuracy
    steps: z.array(expectedStepSchema).optional().describe('Expected steps for accuracy checking'),
    ordering: z
      .enum(['strict', 'relaxed', 'unordered'])
      .optional()
      .describe('How to compare step ordering (default: relaxed)'),
    allowRepeatedSteps: z.boolean().optional().describe('Whether to allow repeated steps (default: true)'),

    // Efficiency
    maxSteps: z.number().int().optional().describe('Maximum number of steps allowed'),
    maxTotalTokens: z.number().int().optional().describe('Maximum total tokens across all model_generation steps'),
    maxTotalDurationMs: z.number().optional().describe('Maximum total duration in milliseconds'),
    noRedundantCalls: z
      .boolean()
      .optional()
      .describe('Whether to penalize redundant calls (same tool + same args consecutively, default: true)'),

    // Blacklist
    blacklistedTools: z.array(z.string()).optional().describe('Tool names that should never appear'),
    blacklistedSequences: z
      .array(z.array(z.string()))
      .optional()
      .describe('Tool name sequences that should never appear'),

    // Tool failure tolerance
    maxRetriesPerTool: z.number().int().optional().describe('Maximum retries per tool before penalizing (default: 2)'),
  })
  .optional()
  .nullable()
  .describe('Expected trajectory configuration for trajectory scoring');

// Dataset item source tracking
const datasetItemSourceSchema = z
  .object({
    type: z
      .enum(['csv', 'json', 'thread', 'trace', 'llm', 'experiment-result', 'candidate-screener'])
      .describe('How this item was created'),
    referenceId: z.string().optional().describe('Reference identifier (e.g., trace id, csv filename)'),
  })
  .optional()
  .describe('Source/provenance of this dataset item');

// Item-level static tool mocks (agent targets only).
const itemToolMockSchema = z.object({
  toolName: z.string().describe('Name of the tool this mock applies to'),
  args: z.record(z.string(), z.unknown()).describe('Arguments to match against the tool call'),
  output: z.unknown().describe('Output served to the agent when matched'),
  matchArgs: z
    .enum(['strict', 'ignore'])
    .optional()
    .describe("Argument matching mode. 'strict' (default) deep-equals args; 'ignore' matches on toolName only"),
});

const toolMocksSchema = z
  .array(itemToolMockSchema)
  .optional()
  .describe('Ordered item-level static tool mocks served in place of executing the real tool');

const unmockedToolPolicySchema = z
  .enum(['allow', 'deny'])
  .optional()
  .describe("Policy for undeclared tool calls. 'allow' runs them live; 'deny' fails the experiment item");

// Diagnostic receipt for item-level tool mocks, persisted on experiment results.
const toolMockReportSchema = z
  .object({
    served: z.array(
      z.object({
        mockIndex: z.number().int(),
        callIndex: z.number().int().optional(),
        toolName: z.string(),
        args: z.unknown(),
      }),
    ),
    matchMode: z.enum(['ordered', 'lookup']).optional(),
    misses: z
      .array(
        z.object({
          toolName: z.string(),
          args: z.unknown(),
          reason: z.enum(['not-recorded', 'args-mismatch', 'exhausted']),
          closestArgs: z.record(z.string(), z.unknown()).optional(),
        }),
      )
      .optional(),
    unconsumed: z.array(z.object({ mockIndex: z.number().int(), toolName: z.string(), args: z.unknown() })),
    liveCalls: z.array(z.object({ toolName: z.string(), args: z.unknown() })),
    failure: z
      .object({
        code: z.enum(['TOOL_MOCK_MISMATCH', 'TOOL_MOCK_EXHAUSTED', 'TOOL_MOCK_NOT_DECLARED']),
        toolName: z.string(),
        args: z.unknown(),
      })
      .optional(),
  })
  .optional()
  .describe('Diagnostic receipt for item-level tool mocks');

// ============================================================================
// Path Parameter Schemas
// ============================================================================

export const datasetIdPathParams = z.object({
  datasetId: z.string().describe('Unique identifier for the dataset'),
});

export const experimentIdPathParams = z.object({
  experimentId: z.string().describe('Unique identifier for the experiment'),
});

export const itemIdPathParams = z.object({
  itemId: z.string().describe('Unique identifier for the dataset item'),
});

export const datasetAndExperimentIdPathParams = z.object({
  datasetId: z.string().describe('Unique identifier for the dataset'),
  experimentId: z.string().describe('Unique identifier for the experiment'),
});

export const experimentResultIdPathParams = z.object({
  datasetId: z.string().describe('Unique identifier for the dataset'),
  experimentId: z.string().describe('Unique identifier for the experiment'),
  resultId: z.string().describe('Unique identifier for the experiment result'),
});

export const datasetExperimentAndItemIdPathParams = z.object({
  datasetId: z.string().describe('Unique identifier for the dataset'),
  experimentId: z.string().describe('Unique identifier for the experiment'),
  itemId: z.string().describe('Unique identifier for the dataset item'),
});

export const datasetAndItemIdPathParams = z.object({
  datasetId: z.string().describe('Unique identifier for the dataset'),
  itemId: z.string().describe('Unique identifier for the dataset item'),
});

// ============================================================================
// Query Parameter Schemas
// ============================================================================

export const paginationQuerySchema = createPagePaginationSchema(10);

/**
 * Order-by query param. Arrives either as a nested object or as a JSON string
 * (bracket notation `orderBy[field]=x&orderBy[direction]=ASC` is reconstructed
 * into a JSON string by `normalizeQueryParams`).
 */
const createOrderByQuerySchema = <const T extends readonly [string, ...string[]]>(fields: T) =>
  z
    .preprocess(
      val => {
        if (typeof val !== 'string') return val;
        try {
          return JSON.parse(val);
        } catch {
          // Let the object schema reject it so the caller gets a 400.
          return val;
        }
      },
      z
        .object({
          field: z.enum(fields),
          direction: z.enum(['ASC', 'DESC']),
        })
        .optional(),
    )
    .optional();

export const listExperimentResultsQuerySchema = paginationQuerySchema.extend({
  tags: z
    .preprocess(v => {
      // Repeated query params arrive as arrays; a single param arrives as a string.
      // Blank values (`?tags=`) mean "no filter", not "match the empty tag".
      const list = typeof v === 'string' ? [v] : v;
      if (!Array.isArray(list)) return list;
      const nonBlank = list.filter(tag => tag !== '');
      return nonBlank.length > 0 ? nonBlank : undefined;
    }, z.array(z.string()).optional())
    .describe('Only return results that have all of these tags'),
  status: z
    .enum(['needs-review', 'reviewed', 'complete'])
    .optional()
    .describe('Only return results with this review status'),
  orderBy: createOrderByQuerySchema(['startedAt', 'createdAt']),
});

const targetTypeQuerySchema = z
  .enum(['agent', 'workflow', 'scorer', 'processor'])
  .optional()
  .describe('Only return records attached to targets of this type');

export const listDatasetsQuerySchema = paginationQuerySchema.extend({
  targetType: targetTypeQuerySchema,
  targetIds: z
    .preprocess(v => {
      // Repeated query params arrive as arrays; a single param arrives as a string.
      const list = typeof v === 'string' ? [v] : v;
      if (!Array.isArray(list)) return list;
      const nonBlank = list.filter(id => id !== '');
      return nonBlank.length > 0 ? nonBlank : undefined;
    }, z.array(z.string()).optional())
    .describe('Only return datasets attached to at least one of these target IDs'),
  datasetIds: z
    .preprocess(v => {
      // Repeated query params arrive as arrays; a single param arrives as a string.
      const list = typeof v === 'string' ? [v] : v;
      if (!Array.isArray(list)) return list;
      // Unlike targetIds, a blank list stays empty so it matches no datasets.
      return list.filter(id => id !== '');
    }, z.array(z.string()).max(100).optional())
    .describe(
      'Only return datasets with these IDs (up to 100). All matches come back on one page; page and perPage are ignored. A blank value matches no datasets.',
    ),
  orderBy: createOrderByQuerySchema(['createdAt', 'updatedAt', 'name']),
});

export const listExperimentsQuerySchema = paginationQuerySchema.extend({
  experimentSetId: z.string().optional(),
  comparisonId: z.string().optional(),
  variantId: z.string().optional(),
  trialIndex: z.coerce.number().int().min(0).optional(),
  targetType: targetTypeQuerySchema,
  targetId: z.string().optional().describe('Only return experiments run against this target ID'),
  orderBy: createOrderByQuerySchema(['createdAt', 'status']),
});

export const tenancyQuerySchema = z.object({
  organizationId: z.string().optional().describe('Restrict lookup to the given organization'),
  projectId: z.string().optional().describe('Restrict lookup to the given project'),
});

export const listItemsQuerySchema = createPagePaginationSchema(10).extend({
  version: z.coerce.number().int().optional(), // Optional version filter for snapshot semantics
  search: z.string().optional(),
  orderBy: createOrderByQuerySchema(['createdAt', 'updatedAt']),
});

// ============================================================================
// Request Body Schemas
// ============================================================================

export const createDatasetBodySchema = z.object({
  name: z.string().describe('Name of the dataset'),
  description: z.string().optional().describe('Description of the dataset'),
  metadata: z.record(z.string(), z.unknown()).optional().describe('Additional metadata'),
  inputSchema: jsonSchemaField.describe('JSON Schema for validating item input'),
  groundTruthSchema: jsonSchemaField.describe('JSON Schema for validating item groundTruth'),
  requestContextSchema: jsonSchemaField.describe('JSON Schema describing expected request context shape'),
  targetType: z.string().optional().describe('Target entity type (e.g. agent, workflow, scorer)'),
  targetIds: z.array(z.string()).optional().describe('IDs of target entities this dataset is attached to'),
  scorerIds: z.array(z.string()).optional().describe('IDs of scorers attached to this dataset'),
});

export const updateDatasetBodySchema = z.object({
  name: z.string().optional().describe('Name of the dataset'),
  description: z.string().optional().describe('Description of the dataset'),
  metadata: z.record(z.string(), z.unknown()).optional().describe('Additional metadata'),
  inputSchema: jsonSchemaField.describe('JSON Schema for validating item input'),
  groundTruthSchema: jsonSchemaField.describe('JSON Schema for validating item groundTruth'),
  requestContextSchema: jsonSchemaField.describe('JSON Schema describing expected request context shape'),
  tags: z.array(z.string()).optional().describe('Tag definitions for categorizing experiment results'),
  targetType: z.string().optional().describe('Target entity type (e.g. agent, workflow, scorer)'),
  targetIds: z.array(z.string()).optional().describe('IDs of target entities this dataset is attached to'),
  scorerIds: z.array(z.string()).optional().nullable().describe('IDs of scorers attached to this dataset'),
});

export const addItemBodySchema = z.object({
  externalId: z.string().optional().nullable().describe('Caller-defined, dataset-local item identity'),
  input: z.unknown().describe('Input data for the dataset item'),
  groundTruth: z.unknown().optional().describe('Expected output for comparison'),
  expectedTrajectory: trajectoryExpectationSchema,
  toolMocks: toolMocksSchema,
  memorySeed: z.object({ workingMemory: z.string().optional() }).optional(),
  toolMockMatchMode: z.enum(['ordered', 'lookup']).optional(),
  unmockedToolPolicy: unmockedToolPolicySchema,
  scorerIds: z.array(z.string()).optional().describe('IDs of scorers selected for this item'),
  requestContext: z.record(z.string(), z.unknown()).optional().describe('Request context preset for this item'),
  metadata: z.record(z.string(), z.unknown()).optional().describe('Additional metadata'),
  source: datasetItemSourceSchema,
});

export const itemsFromThreadBodySchema = z
  .object({
    agentId: z.string().min(1),
    threadId: z.string().min(1),
    resourceId: z.string().min(1).optional(),
    historyLimit: z.union([z.number().int().nonnegative(), z.literal(false)]).optional(),
    mode: z.enum(['turns', 'conversation']).optional(),
  })
  .refine(body => body.mode !== 'conversation' || body.historyLimit === undefined, {
    path: ['historyLimit'],
    message: 'historyLimit is only supported for independent turns.',
  });
export const itemsFromThreadResponseSchema = z.object({
  itemIds: z.array(z.string()),
  turnCount: z.number().int().nonnegative(),
});
export const replayPreviewResponseSchema = z.object({
  turnCount: z.number().int().nonnegative(),
  historyLimit: z.union([z.number(), z.literal(false)]).optional(),
});

export const updateItemBodySchema = z.object({
  input: z.unknown().optional().describe('Input data for the dataset item'),
  groundTruth: z.unknown().optional().describe('Expected output for comparison'),
  expectedTrajectory: trajectoryExpectationSchema,
  toolMocks: toolMocksSchema,
  memorySeed: z.object({ workingMemory: z.string().optional() }).nullable().optional(),
  toolMockMatchMode: z.enum(['ordered', 'lookup']).nullable().optional(),
  unmockedToolPolicy: unmockedToolPolicySchema,
  scorerIds: z.array(z.string()).optional().nullable().describe('IDs of scorers selected for this item'),
  requestContext: z.record(z.string(), z.unknown()).optional().describe('Request context preset for this item'),
  metadata: z.record(z.string(), z.unknown()).optional().describe('Additional metadata'),
  source: datasetItemSourceSchema,
});

export const updateExperimentBodySchema = z
  .object({
    name: z.string().optional().describe('New name of the experiment'),
    description: z.string().optional().describe('New description of the experiment'),
    metadata: z.record(z.string(), z.unknown()).optional().describe('Replacement metadata for the experiment'),
  })
  .strict();

export const triggerExperimentBodySchema = z
  .object({
    start: z
      .boolean()
      .optional()
      .describe(
        'When true (default), spawns the in-process runner. When false, creates the experiment without running it: the caller drives the loop via run-item (targeted) or result submission (target-less).',
      ),
    targetType: z
      .enum(['agent', 'workflow', 'scorer'])
      .optional()
      .describe('Type of target to run against. Required when start is true. Optional for create-only experiments.'),
    targetId: z.string().optional().describe('ID of the target. Required when targetType is set.'),
    id: z
      .string()
      .optional()
      .describe(
        'Caller-supplied experiment id (e.g. a workflow run id) for idempotent create-only requests. Ignored when start is true.',
      ),
    name: z.string().optional().describe('Name of the experiment'),
    description: z.string().optional().describe('Description of the experiment'),
    metadata: z.record(z.string(), z.unknown()).optional().describe('Additional metadata'),
    scorerIds: z.array(z.string()).optional().describe('IDs of scorers to apply'),
    version: z.coerce.number().int().optional().describe('Pin to specific dataset version'),
    toolMockMatchMode: z.enum(['ordered', 'lookup']).optional(),
    unmockedToolPolicy: unmockedToolPolicySchema,
    agentVersion: z.string().optional().describe('Agent version ID to use for experiment'),
    agentModel: z
      .object({ provider: z.string().min(1), modelId: z.string().min(1) })
      .optional()
      .describe(
        'Model to run an agent target on for this experiment only, instead of the model the agent is configured with. Passed per call; the agent itself is not changed and the model is not stored on the experiment.',
      ),
    maxConcurrency: z.number().int().positive().optional().describe('Maximum concurrent executions'),
    itemTimeout: z.number().int().positive().optional().describe('Per-item timeout in milliseconds'),
    maxRetries: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Retries per item after a failed attempt (tool-mock and abort errors are never retried)'),
    durable: z
      .boolean()
      .optional()
      .describe(
        'Start the experiment as a durable evented workflow instead of in this process. Its events go on the Mastra pubsub, so it only runs where something handles them. Only serializable options are allowed.',
      ),
    provenance: z
      .object({
        source: z.string().optional(),
        sourceId: z.string().optional(),
        sourceVersion: z.string().optional(),
        metadata: z.record(z.string(), z.unknown()).optional(),
      })
      .optional()
      .describe('Caller-provided provenance claims for the experiment execution'),
    grouping: z
      .object({
        experimentSetId: z.string().optional(),
        comparisonId: z.string().optional(),
        variantId: z.string().optional(),
        trialIndex: z.number().int().min(0).optional(),
      })
      .optional()
      .describe('Stable grouping dimensions for comparisons and repeated trials'),
    requestContext: z
      .record(z.string(), z.unknown())
      .optional()
      .describe('Global request context passed to the target'),
    versions: z
      .object({
        agents: z
          .record(
            z.string(),
            z.union([z.object({ versionId: z.string() }), z.object({ status: z.enum(['draft', 'published']) })]),
          )
          .optional(),
        defaultStatus: z.enum(['draft', 'published']).optional(),
      })
      .optional()
      .describe('Version overrides for sub-agent delegation during experiment execution'),
  })
  .refine(body => !body.agentModel || body.targetType === 'agent', {
    path: ['agentModel'],
    message: 'agentModel is only supported when targetType is "agent"',
  })
  .refine(body => !body.agentModel || body.start !== false, {
    path: ['agentModel'],
    message: 'agentModel is not supported for create-only experiments (start: false)',
  });

export const runExperimentItemBodySchema = z.object({
  attempt: z.number().int().min(0).optional().describe('Zero-based repetition index. Defaults to 0.'),
  requestContext: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Request context merged with the item's own request context (item wins)"),
});

export const submitExperimentResultBodySchema = z.object({
  itemId: z.string().describe('Dataset item this result belongs to'),
  attempt: z.number().int().min(0).optional().describe('Zero-based repetition index. Defaults to 0.'),
  input: z.unknown().optional().describe('Input replayed by the external runner. Defaults to the dataset item input.'),
  output: z.unknown().optional().describe('Output produced by the external runner'),
  groundTruth: z.unknown().optional().describe('Ground truth. Defaults to the dataset item groundTruth.'),
  error: z
    .object({
      message: z.string(),
      stack: z.string().optional(),
      code: z.string().optional(),
    })
    .nullable()
    .optional()
    .describe('Failure info when the item run failed'),
  startedAt: z.coerce.date().optional(),
  completedAt: z.coerce.date().optional(),
  traceId: z.string().optional(),
  scores: z
    .array(
      z.object({
        scorerId: z.string(),
        scorerName: z.string().optional(),
        score: z.number(),
        reason: z.string().optional(),
        metadata: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .optional()
    .describe('Externally computed scores, persisted keyed by runId = experimentId'),
});

const compareExperimentIdsBodySchema = z
  .object({
    experimentIds: z
      .array(z.string().min(1))
      .min(2)
      .max(10)
      .describe('IDs of the experiments to compare (2 to 10). Each one gets a result entry per item.'),
    baselineId: z
      .string()
      .optional()
      .describe('Experiment the others are compared against. Must be one of experimentIds. Defaults to the first.'),
  })
  .refine(body => !body.baselineId || body.experimentIds.includes(body.baselineId), {
    path: ['baselineId'],
    message: 'baselineId must be one of experimentIds',
  });

/** Body sent by clients released before N-way comparison. Mapped to the experimentIds shape. */
const legacyCompareExperimentsBodySchema = z
  .object({
    experimentIdA: z.string().min(1).describe('Deprecated: use experimentIds. Baseline experiment ID.'),
    experimentIdB: z.string().min(1).describe('Deprecated: use experimentIds. Contender experiment ID.'),
  })
  .transform(({ experimentIdA, experimentIdB }) => ({
    experimentIds: [experimentIdA, experimentIdB],
    baselineId: experimentIdA,
  }));

export const compareExperimentsBodySchema = z.union([
  compareExperimentIdsBodySchema,
  legacyCompareExperimentsBodySchema,
]);

// ============================================================================
// Response Schemas
// ============================================================================

// Dataset entity schema
export const datasetResponseSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional().nullable(),
  metadata: z.record(z.string(), z.unknown()).optional().nullable(),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
  groundTruthSchema: z.record(z.string(), z.unknown()).optional(),
  requestContextSchema: z.record(z.string(), z.unknown()).optional(),
  tags: z.array(z.string()).optional().nullable(),
  targetType: z.string().optional().nullable(),
  targetIds: z.array(z.string()).optional().nullable(),
  scorerIds: z.array(z.string()).optional().nullable(),
  version: z.number().int(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

// Dataset item entity schema
export const datasetItemResponseSchema = z.object({
  id: z.string(),
  datasetId: z.string(),
  datasetVersion: z.number().int(),
  externalId: z.string().optional().nullable(),
  input: z.unknown(),
  groundTruth: z.unknown().optional(),
  expectedTrajectory: z.unknown().optional(),
  toolMocks: toolMocksSchema.nullable(),
  memorySeed: z.object({ workingMemory: z.string().optional() }).nullable().optional(),
  toolMockMatchMode: z.enum(['ordered', 'lookup']).nullable().optional(),
  unmockedToolPolicy: unmockedToolPolicySchema.nullable(),
  scorerIds: z.array(z.string()).optional().nullable(),
  requestContext: z.record(z.string(), z.unknown()).optional().nullable(),
  metadata: z.record(z.string(), z.unknown()).optional().nullable(),
  source: datasetItemSourceSchema.nullable(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

// Experiment entity schema
export const experimentResponseSchema = z.object({
  id: z.string(),
  datasetId: z.string().nullable(),
  datasetVersion: z.number().int().nullable(),
  agentVersion: z.string().nullable().optional(),
  targetType: z.enum(['agent', 'workflow', 'scorer', 'processor']).nullable(),
  targetId: z.string().nullable(),
  scorerIds: z.array(z.string()).nullable().optional(),
  scorerVersions: z
    .record(z.string(), z.string())
    .nullable()
    .optional()
    .describe('Stored-scorer version IDs pinned for this experiment, keyed by scorer ID'),
  name: z.string().optional(),
  description: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  provenance: z
    .object({
      source: z.string().optional(),
      sourceId: z.string().optional(),
      sourceVersion: z.string().optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
    })
    .nullable()
    .optional(),
  runnerAttestation: z
    .object({
      runnerId: z.string(),
      invocationId: z.string(),
      runnerVersion: z.string().optional(),
    })
    .nullable()
    .optional(),
  experimentSetId: z.string().nullable().optional(),
  comparisonId: z.string().nullable().optional(),
  variantId: z.string().nullable().optional(),
  trialIndex: z.number().int().nullable().optional(),
  status: z.enum(['pending', 'running', 'completed', 'failed']),
  totalItems: z.number(),
  succeededCount: z.number(),
  failedCount: z.number(),
  skippedCount: z.number(),
  startedAt: z.coerce.date().nullable(),
  completedAt: z.coerce.date().nullable(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

// Scorer result schema
export const scorerResultSchema = z.object({
  scorerId: z.string(),
  scorerName: z.string(),
  score: z.number().nullable(),
  reason: z.string().nullable(),
  error: z.string().nullable(),
  notScorable: z.object({ step: z.string(), reason: z.string().optional() }).optional(),
  targetScope: z.enum(['span', 'trajectory']).optional(),
  failedStep: z.string().optional(),
  completedSteps: z.array(z.string()).optional(),
});

// Agent target output. Lenient: legacy rows persisted `error` as `{}` and arbitrary extra fields.
const agentTurnOutputSchema = z
  .object({
    text: z.string().optional(),
    reasoningText: z.string().optional(),
    workingMemory: z.string().nullable().optional(),
    durationMs: z.number().nonnegative().optional(),
    replay: z
      .object({
        mode: z.enum(['turns', 'conversation']).optional(),
        sourceThreadId: z.string().optional(),
        turnIndex: z.number().int().optional(),
        turnCount: z.number().int(),
        expectedTrajectory: trajectoryExpectationSchema,
        memorySeed: z.object({ workingMemory: z.string().optional() }).optional(),
      })
      .optional(),
    object: z.unknown().optional(),
    toolCalls: z.array(z.record(z.string(), z.unknown())).optional(),
    toolResults: z.array(z.record(z.string(), z.unknown())).optional(),
    sources: z.array(z.record(z.string(), z.unknown())).optional(),
    files: z.array(z.record(z.string(), z.unknown())).optional(),
    usage: z.record(z.string(), z.unknown()).optional(),
    traceId: z.string().nullable().optional(),
    error: z
      .object({ message: z.string().optional(), stack: z.string().optional() })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();

export const agentExperimentOutputSchema = agentTurnOutputSchema.extend({
  turns: z
    .array(
      z.object({
        turnIndex: z.number().int().nonnegative(),
        sourceMessageId: z.string().optional(),
        unresolvedToolCalls: z.array(z.string()).optional(),
        input: z.unknown(),
        groundTruth: z.unknown().optional(),
        expectedTrajectory: trajectoryExpectationSchema,
        output: agentTurnOutputSchema.nullable(),
        workingMemoryBefore: z.string().nullable().optional(),
        toolMockReport: toolMockReportSchema,
        scores: z.array(scorerResultSchema),
        traceId: z.string().nullable(),
        durationMs: z.number().nonnegative(),
        error: z.object({ message: z.string(), stack: z.string().optional(), code: z.string().optional() }).nullable(),
      }),
    )
    .optional(),
});

export const scorerExperimentOutputSchema = z
  .object({
    score: z.number().nullable(),
    reason: z.string().nullable(),
    notScorable: z.unknown().optional(),
  })
  .passthrough();

// Experiment result entity schema
const experimentResultBaseSchema = z.object({
  id: z.string(),
  experimentId: z.string(),
  itemId: z.string(),
  itemDatasetVersion: z.number().int().nullable(),
  input: z.unknown(),
  groundTruth: z.unknown().nullable(),
  metadata: z.record(z.string(), z.unknown()).optional().nullable(),
  expectedTrajectory: z.unknown().optional(),
  error: z
    .object({
      message: z.string(),
      stack: z.string().optional(),
      code: z.string().optional(),
    })
    .nullable(),
  startedAt: z.coerce.date(),
  completedAt: z.coerce.date(),
  retryCount: z.number(),
  attempt: z.number().int().optional(),
  traceId: z.string().nullable(),
  status: z.enum(['needs-review', 'reviewed', 'complete']).nullable().optional(),
  tags: z.array(z.string()).nullable().optional(),
  comment: z.string().nullable().optional(),
  toolMockReport: toolMockReportSchema.nullable(),
  createdAt: z.coerce.date(),
});

// Discriminated by the parent experiment's targetType so clients can narrow `output`.
export const experimentResultResponseSchema = z.union([
  experimentResultBaseSchema.extend({
    targetType: z.literal('agent'),
    output: agentExperimentOutputSchema.nullable(),
  }),
  experimentResultBaseSchema.extend({
    targetType: z.literal('scorer'),
    output: scorerExperimentOutputSchema.nullable(),
  }),
  experimentResultBaseSchema.extend({
    targetType: z.enum(['workflow', 'processor']).nullable(),
    output: z.unknown().nullable(),
  }),
]);

// Returned by the run-item route: the upserted result row plus the scorer runs.
export const runExperimentItemResponseSchema = z.object({
  result: experimentResultResponseSchema,
  scores: z.array(
    z.object({
      scorerId: z.string(),
      scorerName: z.string(),
      score: z.number().nullable(),
      reason: z.string().nullable(),
      error: z.string().nullable(),
      // Set when the scorer declared the item not scorable; `score` and `error` are null.
      notScorable: z.object({ step: z.string(), reason: z.string().optional() }).optional(),
      failedStep: z.string().optional(),
      completedSteps: z.array(z.string()).optional(),
      targetScope: z.enum(['span', 'trajectory']).optional(),
      stepId: z.string().optional(),
    }),
  ),
});

export const updateExperimentResultBodySchema = z.object({
  status: z.enum(['needs-review', 'reviewed', 'complete']).nullable().optional(),
  tags: z.array(z.string()).optional(),
  comment: z.string().nullable().optional(),
});

// Comparison item schema (MVP shape)
const comparisonItemSchema = z.object({
  itemId: z.string(),
  input: z.unknown().nullable(),
  groundTruth: z.unknown().nullable(),
  results: z.record(
    z.string(),
    z
      .object({
        output: z.unknown().nullable(),
        scores: z.record(z.string(), z.number().nullable()),
      })
      .nullable(),
  ),
});

// Comparison result schema
export const comparisonResponseSchema = z.object({
  baselineId: z.string(),
  items: z.array(comparisonItemSchema),
});

// Experiment summary schema (returned by trigger experiment)
// Note: completedAt is nullable for pending/running experiments (async trigger)
export const experimentSummaryResponseSchema = z.object({
  experimentId: z.string(),
  status: z.enum(['pending', 'running', 'completed', 'failed']),
  totalItems: z.number(),
  succeededCount: z.number(),
  failedCount: z.number(),
  datasetVersion: z.number().int().optional().describe('Dataset version pinned on the experiment (create-only)'),
  // Nullable: a create-only request returns the persisted startedAt, which is
  // null until the experiment transitions to running.
  startedAt: z.coerce.date().nullable(),
  completedAt: z.coerce.date().nullable(),
  results: z.array(
    z.object({
      itemId: z.string(),
      itemDatasetVersion: z.number().int().nullable(),
      input: z.unknown(),
      output: z.unknown().nullable(),
      groundTruth: z.unknown().nullable(),
      metadata: z.record(z.string(), z.unknown()).optional().nullable(),
      error: z.string().nullable(),
      startedAt: z.coerce.date(),
      completedAt: z.coerce.date(),
      retryCount: z.number(),
      toolMockReport: toolMockReportSchema.nullable(),
      scores: z.array(
        z.object({
          scorerId: z.string(),
          scorerName: z.string(),
          score: z.number().nullable(),
          reason: z.string().nullable(),
          error: z.string().nullable(),
        }),
      ),
    }),
  ),
});

// ============================================================================
// List Response Schemas
// ============================================================================

export const listDatasetsResponseSchema = z.object({
  datasets: z.array(datasetResponseSchema),
  pagination: paginationInfoSchema,
});

export const listItemsResponseSchema = z.object({
  items: z.array(datasetItemResponseSchema),
  pagination: paginationInfoSchema,
});

export const listExperimentsResponseSchema = z.object({
  experiments: z.array(experimentResponseSchema),
  pagination: paginationInfoSchema,
});

export const listExperimentResultsResponseSchema = z.object({
  results: z.array(experimentResultResponseSchema),
  pagination: paginationInfoSchema,
});

export const experimentReviewCountsSchema = z.object({
  experimentId: z.string(),
  total: z.number().int(),
  needsReview: z.number().int(),
  reviewed: z.number().int(),
  complete: z.number().int(),
});

export const reviewSummaryResponseSchema = z.object({
  counts: z.array(experimentReviewCountsSchema),
});

// ============================================================================
// Version Schemas
// ============================================================================

// Path params for item version routes
export const datasetItemVersionPathParams = z.object({
  datasetId: z.string().describe('Unique identifier for the dataset'),
  itemId: z.string().describe('Unique identifier for the dataset item'),
  datasetVersion: z.coerce.number().int().describe('Dataset version number'),
});

// Item history row response schema (SCD-2 DatasetItemRow shape)
export const itemVersionResponseSchema = z.object({
  id: z.string(),
  datasetId: z.string(),
  datasetVersion: z.number().int(),
  input: z.unknown(),
  groundTruth: z.unknown().optional(),
  expectedTrajectory: z.unknown().optional(),
  toolMocks: toolMocksSchema.nullable(),
  memorySeed: z.object({ workingMemory: z.string().optional() }).nullable().optional(),
  toolMockMatchMode: z.enum(['ordered', 'lookup']).nullable().optional(),
  unmockedToolPolicy: unmockedToolPolicySchema.nullable(),
  scorerIds: z.array(z.string()).optional().nullable(),
  requestContext: z.record(z.string(), z.unknown()).optional().nullable(),
  metadata: z.record(z.string(), z.unknown()).optional().nullable(),
  validTo: z.number().int().nullable(),
  isDeleted: z.boolean(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export const listItemVersionsResponseSchema = z.object({
  history: z.array(itemVersionResponseSchema),
});

// Dataset version response schema
export const datasetVersionResponseSchema = z.object({
  id: z.string(),
  datasetId: z.string(),
  version: z.number().int(),
  createdAt: z.coerce.date(),
});

export const listDatasetVersionsResponseSchema = z.object({
  versions: z.array(datasetVersionResponseSchema),
  pagination: paginationInfoSchema,
});

// ============================================================================
// Batch Operation Schemas
// ============================================================================

export const batchInsertItemsBodySchema = z.object({
  items: z.array(
    z.object({
      externalId: z.string().optional().nullable(),
      input: z.unknown(),
      groundTruth: z.unknown().optional(),
      expectedTrajectory: trajectoryExpectationSchema,
      toolMocks: toolMocksSchema,
      memorySeed: z.object({ workingMemory: z.string().optional() }).optional(),
      toolMockMatchMode: z.enum(['ordered', 'lookup']).optional(),
      unmockedToolPolicy: unmockedToolPolicySchema,
      scorerIds: z.array(z.string()).optional(),
      requestContext: z.record(z.string(), z.unknown()).optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
      source: datasetItemSourceSchema,
    }),
  ),
});

export const batchInsertItemsResponseSchema = z.object({
  items: z.array(datasetItemResponseSchema),
  count: z.number(),
});

export const batchDeleteItemsBodySchema = z.object({
  itemIds: z.array(z.string()),
});

export const batchDeleteItemsResponseSchema = z.object({
  success: z.boolean(),
  deletedCount: z.number(),
});

// ============================================================================
// AI Generation Schemas
// ============================================================================

export const generateItemsBodySchema = z.object({
  modelId: z.string().describe('Model identifier in "provider/model" format (e.g., "openai/gpt-4o")'),
  prompt: z.string().describe('Description of the kind of test data to generate'),
  count: z.number().int().min(1).max(50).default(5).describe('Number of items to generate'),
  agentContext: z
    .object({
      description: z.string().optional(),
      instructions: z.string().optional(),
      tools: z.array(z.string()).optional(),
    })
    .optional()
    .describe('Context about the agent to generate relevant test data'),
});

const generatedItemSchema = z.object({
  input: z.unknown(),
  groundTruth: z.unknown().optional(),
});

export const generateItemsResponseSchema = z.object({
  items: z.array(generatedItemSchema),
});

// ============================================================================
// Cluster Failures
// ============================================================================

export const clusterFailuresBodySchema = z.object({
  modelId: z.string().describe('Model identifier in "provider/model" format (e.g., "openai/gpt-4o")'),
  items: z
    .array(
      z.object({
        id: z.string(),
        input: z.unknown(),
        output: z.unknown().optional(),
        error: z.string().optional(),
        scores: z.record(z.string(), z.number()).optional(),
        existingTags: z.array(z.string()).optional().describe('Tags already applied to this item'),
      }),
    )
    .min(1)
    .max(200)
    .describe('Failure items to cluster'),
  availableTags: z
    .array(z.string())
    .optional()
    .describe('Existing tag vocabulary from the dataset. The LLM should prefer reusing these tags when applicable.'),
  prompt: z
    .string()
    .optional()
    .describe('Optional user instructions to guide the analysis (e.g., "focus on tool usage failures")'),
});

const failureClusterSchema = z.object({
  id: z.string().describe('A unique cluster identifier'),
  label: z.string().describe('Short label for this failure pattern'),
  description: z.string().describe('Description of the common pattern'),
  itemIds: z.array(z.string()).describe('IDs of items belonging to this cluster'),
});

export const clusterFailuresResponseSchema = z.object({
  clusters: z.array(failureClusterSchema),
  /** Per-item proposed tag assignments. Each entry maps an item ID to the tags the LLM suggests adding. */
  proposedTags: z
    .array(
      z.object({
        itemId: z.string(),
        tags: z.array(z.string()),
        reason: z.string().describe('Brief explanation of why these tags were assigned to this item'),
      }),
    )
    .optional(),
});
