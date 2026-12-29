import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RequestContext } from '@mastra/core/di';
import { MastraError, getErrorFromUnknown } from '@mastra/core/error';
import type { Mastra } from '@mastra/core/mastra';
import {
  EntityType,
  SpanType,
  createObservabilityContext,
  executeWithContext,
  getOrCreateSpan,
  getWorkflowResumeTracingContext,
  wrapMastra,
} from '@mastra/core/observability';
import type {
  AnySpan,
  ObservabilityInstance,
  ResumeTracingContext,
  SpanSnapshot,
  StartSpanOptions,
  TracingOptions,
} from '@mastra/core/observability';
import { toStandardSchema } from '@mastra/core/schema';
import type { PublicSchema } from '@mastra/core/schema';
import { validateStepInput, validateStepRequestContext, workflowTermination } from '@mastra/core/workflows';
import { ApplicationFailure, CancelledFailure } from '@temporalio/activity';
import type { WorkerOptions, WorkerPlugin } from '@temporalio/worker';
import type { TemporalActivityBinding } from './transforms/activities';
import { buildTemporalActivitiesModule } from './transforms/activities';
import type { StepFailureDetails, TracingParams } from './transforms/temporal-workflow-runtime';
import { buildTemporalWorkflowModule } from './transforms/workflows';

const CACHE_PATH = 'node_modules/.mastra';
const WORKFLOW_FILE_NAME = 'workflow.mjs';
const ACTIVITIES_FILE_NAME = 'activities.mjs';
const ACTIVITY_BINDINGS_FILE_NAME = 'activity-bindings.json';
const START_SPAN_ACTIVITY = 'mastra.span.start';
const END_SPAN_ACTIVITY = 'mastra.span.end';

function getGeneratedWorkflowModulePath(outputDir: string): string {
  return path.join(outputDir, WORKFLOW_FILE_NAME);
}

function getGeneratedActivitiesModulePath(outputDir: string): string {
  return path.join(outputDir, ACTIVITIES_FILE_NAME);
}

function getActivityBindingsPath(outputDir: string): string {
  return path.join(outputDir, ACTIVITY_BINDINGS_FILE_NAME);
}

interface ActivityParams extends Record<string, unknown> {
  inputData?: unknown;
  requestContext?: Record<string, unknown>;
  validateInputs?: boolean;
  tracing?: TracingParams;
}

type GeneratedActivity = (params: ActivityParams) => Promise<unknown>;

interface GeneratedStep {
  execute: GeneratedActivity;
  inputSchema?: PublicSchema;
  requestContextSchema?: PublicSchema;
}

type GeneratedActivitiesModule = Record<string, GeneratedActivity | GeneratedStep | undefined>;

/** A span the Workflow keeps between Activities: `snapshot` to end it, `context` to go under it. */
interface DurableSpan {
  /** An unsampled span has no snapshot, since nothing ends it. */
  snapshot?: SpanSnapshot<SpanType>;
  context: ResumeTracingContext;
}

interface StartSpanParams extends ActivityParams {
  workflowId: string;
  runId?: string;
  resourceId?: string;
  /** Set for the step span of a nested workflow. Without it the span is the run's. */
  stepId?: string;
  input?: unknown;
  tracingOptions?: TracingOptions;
  resumeFrom?: ResumeTracingContext;
}

interface SpanResult {
  status: 'success' | 'failed' | 'suspended' | 'canceled' | 'tripwire';
  output?: unknown;
  error?: unknown;
  tripwire?: StepFailureDetails['tripwire'];
}

interface EndSpanParams extends ActivityParams, SpanResult {
  snapshot: SpanSnapshot<SpanType>;
}

function toRequestContext(params: ActivityParams): RequestContext {
  return new RequestContext(Object.entries(params.requestContext ?? {}));
}

/** The Mastra instance of the entry file. Modules built before tracing export none. */
function getMastra(activityModule: GeneratedActivitiesModule): Mastra | undefined {
  return (activityModule.__getTemporalMastra as (() => Mastra) | undefined)?.();
}

function stepSpanOptions(stepId: string, input: unknown) {
  return {
    name: `workflow step: '${stepId}'`,
    type: SpanType.WORKFLOW_STEP as const,
    outcome: null,
    entityType: EntityType.WORKFLOW_STEP,
    entityId: stepId,
    input,
  };
}

/**
 * Starts a span under one that another Activity or Worker made. Rebuilt from its snapshot, that
 * span is the new span's parent, as in a local run. An unsampled one has no snapshot and no span.
 */
function startSpanUnder<TType extends SpanType>(
  observability: ObservabilityInstance,
  { parentSnapshot, tracingPolicy }: TracingParams,
  options: StartSpanOptions<TType>,
) {
  return observability.startSpan({
    ...options,
    tracingPolicy,
    ...(parentSnapshot ? { parent: observability.rebuildSpan(parentSnapshot) } : { samplingDecision: false }),
  });
}

function startSpan(mastra: Mastra | undefined, params: StartSpanParams): DurableSpan | undefined {
  const { workflowId, runId, resourceId, stepId, input, tracing = {}, tracingOptions, resumeFrom } = params;
  const requestContext = toRequestContext(params);
  const observability = mastra?.observability.getSelectedInstance({ requestContext });
  if (!observability) {
    return undefined;
  }

  const runSpanOptions = {
    name: resumeFrom ? `workflow run: '${workflowId}' (resumed)` : `workflow run: '${workflowId}'`,
    type: SpanType.WORKFLOW_RUN as const,
    outcome: null,
    entityType: EntityType.WORKFLOW_RUN,
    entityId: workflowId,
    entityName: workflowId,
    input,
    metadata: { resourceId, runId, ...(resumeFrom && { resumed: true, resumedFromSpanId: resumeFrom.spanId }) },
    requestContext,
  };
  let span: AnySpan | undefined;

  if (tracing.span) {
    span = startSpanUnder(observability, tracing, { ...tracing.span, outcome: null, input, requestContext });
  } else if (stepId !== undefined) {
    span = startSpanUnder(observability, tracing, { ...stepSpanOptions(stepId, input), requestContext });
  } else if (tracing.parent && !resumeFrom) {
    const metadata = { ...runSpanOptions.metadata, ...tracingOptions?.metadata };
    span = startSpanUnder(observability, tracing, { ...runSpanOptions, metadata });
  } else {
    span = getOrCreateSpan({
      ...runSpanOptions,
      tracingPolicy: tracing.tracingPolicy,
      tracingOptions,
      resumeFrom,
      mastra,
    });
  }

  const context = getWorkflowResumeTracingContext(span);
  return context && { ...(span?.isValid && { snapshot: span.snapshot() }), context };
}

/** Tracing never fails a run: when observability throws, the step runs without the span. */
function startStepSpan(
  mastra: Mastra | undefined,
  tracing: TracingParams,
  stepId: string,
  input: unknown,
  requestContext: RequestContext,
): AnySpan | undefined {
  try {
    const observability = mastra?.observability.getSelectedInstance({ requestContext });
    return (
      observability && startSpanUnder(observability, tracing, { ...stepSpanOptions(stepId, input), requestContext })
    );
  } catch {
    return undefined;
  }
}

/** Gives the step its span as tracing context. When observability throws, the step runs without it. */
function addTracingContext<T extends object>(params: T, mastra: Mastra | undefined, currentSpan: AnySpan): T {
  try {
    return {
      ...params,
      ...createObservabilityContext({ currentSpan }),
      mastra: mastra && wrapMastra(mastra, { currentSpan }),
    };
  } catch {
    return params;
  }
}

/** Never throws, so the step keeps its own result or error. */
function endSpan(span: AnySpan | undefined, { status, output, error, tripwire }: SpanResult): void {
  try {
    const termination = workflowTermination({ status, error, tripwire });

    if (status === 'failed') {
      span?.error({ ...termination, error: getErrorFromUnknown(error), attributes: { status } });
    } else {
      span?.end({ ...termination, output, attributes: { status } });
    }
  } catch {}
}

function isSuspension(output: unknown): output is { suspendPayload?: unknown } {
  return (output as { __temporalSuspension?: boolean } | undefined)?.__temporalSuspension === true;
}

/**
 * Temporal reduces a thrown error to its class name and message, so the step's own fields go in
 * the failure's `details` for start() to rebuild the result a local run returns.
 */
function toStepFailureDetails(error: unknown): StepFailureDetails {
  const serialized = getErrorFromUnknown(error, { serializeStack: false }).toJSON();
  let details: StepFailureDetails['error'];
  try {
    // The default payload converter throws on fields JSON cannot hold, such as a BigInt.
    details = JSON.parse(JSON.stringify(serialized));
  } catch {
    details = { name: serialized.name, message: serialized.message };
  }

  // Matched by name because `instanceof` misses a TripWire from another copy of @mastra/core.
  if (error instanceof Error && error.name === 'TripWire') {
    const { options, processorId } = error as Error & {
      options?: { retry?: boolean; metadata?: Record<string, unknown> };
      processorId?: string;
    };

    return {
      error: details,
      tripwire: { reason: error.message, retry: options?.retry, metadata: options?.metadata, processorId },
    };
  }

  return { error: details };
}

/** Fails as Temporal's own conversion would (same type, message and retries), plus the details. */
async function runStep(execute: () => Promise<unknown>, span?: AnySpan): Promise<unknown> {
  try {
    const output = await executeWithContext({ span, fn: execute });
    endSpan(
      span,
      isSuspension(output) ? { status: 'suspended', output: output.suspendPayload } : { status: 'success', output },
    );
    return output;
  } catch (error) {
    // Temporal names the reason in the message. A cancel request or a Worker shutdown stops the
    // attempt from outside, and Temporal runs the step again after a shutdown. A timeout and the
    // other reasons record the attempt as failed.
    const canceled = error instanceof CancelledFailure && ['CANCELLED', 'WORKER_SHUTDOWN'].includes(error.message);
    endSpan(span, canceled ? { status: 'canceled' } : { status: 'failed', error });
    // A step's own ApplicationFailure and Temporal's cancellation pass through unchanged.
    if (error instanceof ApplicationFailure || error instanceof CancelledFailure) {
      throw error;
    }

    throw ApplicationFailure.fromError(error, { details: [toStepFailureDetails(error)] });
  }
}

/**
 * Activities queued by a Workflow built before `validateInputs` existed carry no flag and run
 * unchecked. A mismatch is non-retryable because a retry gets the same input.
 */
async function checkStepParams(
  stepId: string,
  { inputSchema, requestContextSchema }: GeneratedStep,
  { validateInputs, ...params }: ActivityParams,
): Promise<ActivityParams> {
  if (validateInputs !== true) {
    return params;
  }

  const [input, requestContext] = await Promise.all([
    validateStepInput({
      prevOutput: params.inputData,
      step: { inputSchema: inputSchema && toStandardSchema(inputSchema) },
      validateInputs: true,
    }),
    validateStepRequestContext({
      requestContext: new RequestContext(Object.entries(params.requestContext ?? {})),
      step: { id: stepId, requestContextSchema: requestContextSchema && toStandardSchema(requestContextSchema) },
      validateInputs: true,
    }),
  ]);

  // Input errors win, as in Mastra's step handler.
  const error = input.validationError ?? requestContext.validationError;

  if (error) {
    throw ApplicationFailure.create({
      type: error instanceof MastraError ? error.id : error.name,
      message: error.message,
      nonRetryable: true,
      cause: error,
      details: [toStepFailureDetails(error)],
    });
  }

  return { ...params, inputData: input.inputData };
}

export class MastraPlugin implements WorkerPlugin {
  #prebuildPath: string | null = null;
  #prebuildPromise: Promise<ReturnType<typeof this.getTemporalWorkerOptions>> | null = null;
  #compiledActivitiesModules = new Map<string, Promise<GeneratedActivitiesModule>>();
  name = 'Mastra';

  constructor(
    private readonly entryFile: string,
    private readonly projectRoot: string = process.cwd(),
  ) {}

  async #bundleMastra(entryFile: string, projectRoot: string, outputDirectory: string): Promise<string> {
    const { BuildBundler } = await import('./mastra-deployer');
    const normalizedEntryFile = entryFile.startsWith('file:/') ? fileURLToPath(entryFile) : entryFile;
    const mastraBundler = new BuildBundler();
    await mastraBundler.prepare(outputDirectory);
    await mastraBundler.bundle(normalizedEntryFile, outputDirectory, {
      toolsPaths: [],
      projectRoot,
    });

    return path.join(outputDirectory, 'output', 'index.mjs');
  }

  /**
   * @deprecated Please use the constructor params instead.
   */
  async prebuild({
    entryFile,
    projectRoot = process.cwd(),
  }: {
    entryFile: string;
    projectRoot?: string;
  }): Promise<ReturnType<typeof this.getTemporalWorkerOptions>> {
    return this.#prebuild(entryFile, projectRoot);
  }

  async #prebuild(entryFile: string, projectRoot: string): Promise<ReturnType<typeof this.getTemporalWorkerOptions>> {
    const temporalOutputDir = path.resolve(projectRoot, CACHE_PATH);
    const compiledEntryPath = await this.#bundleMastra(entryFile, projectRoot, temporalOutputDir);

    await buildTemporalWorkflowModule(compiledEntryPath, temporalOutputDir, WORKFLOW_FILE_NAME);

    const { activityBindings } = await buildTemporalActivitiesModule(
      compiledEntryPath,
      temporalOutputDir,
      ACTIVITIES_FILE_NAME,
    );

    await writeFile(getActivityBindingsPath(temporalOutputDir), JSON.stringify(activityBindings, null, 2), 'utf8');

    this.#prebuildPath = temporalOutputDir;
    return this.getTemporalWorkerOptions(temporalOutputDir);
  }

  #loadActivityBindings(activityBindingsPath: string): TemporalActivityBinding[] {
    try {
      const bindings = JSON.parse(readFileSync(activityBindingsPath, 'utf8')) as TemporalActivityBinding[];
      return bindings;
    } catch (error) {
      throw new Error(`MastraPlugin.prebuild() must be called before use, or ${activityBindingsPath} must exist`, {
        cause: error,
      });
    }
  }

  #loadCompiledActivitiesModule(activitiesModulePath: string): Promise<GeneratedActivitiesModule> {
    const cachedModule = this.#compiledActivitiesModules.get(activitiesModulePath);
    if (cachedModule) {
      return cachedModule;
    }

    const modulePromise = import(
      `${pathToFileURL(activitiesModulePath).href}?t=${Date.now()}`
    ) as Promise<GeneratedActivitiesModule>;

    this.#compiledActivitiesModules.set(activitiesModulePath, modulePromise);
    return modulePromise;
  }

  #generateActivityBindings(
    activityBindings: TemporalActivityBinding[],
    compiledActivitiesPath: string,
  ): Record<string, GeneratedActivity> {
    const generatedActivities: Record<string, GeneratedActivity> = {};
    for (const binding of activityBindings) {
      if (generatedActivities[binding.stepId]) {
        continue;
      }

      generatedActivities[binding.stepId] = async ({ tracing, ...stepParams }) => {
        const activityModule = await this.#loadCompiledActivitiesModule(compiledActivitiesPath);
        const activity = activityModule[binding.exportName];

        if (typeof activity !== 'function' && typeof activity?.execute !== 'function') {
          throw new Error(`Unable to load activity '${binding.exportName}' from ${compiledActivitiesPath}`);
        }

        const mastra = getMastra(activityModule);
        const requestContext = toRequestContext(stepParams);
        const span = tracing && startStepSpan(mastra, tracing, binding.stepId, stepParams.inputData, requestContext);
        const params = span ? addTracingContext(stepParams, mastra, span) : stepParams;

        // Mappings are plain functions, and so are steps generated by an older plugin version.
        // Those steps run unchecked.
        return runStep(
          async () =>
            typeof activity === 'function'
              ? activity(params)
              : activity.execute(await checkStepParams(binding.stepId, activity, params)),
          span,
        );
      };
    }

    // Spans of a run and of a nested workflow outlast one Activity. Tracing never fails a run, so
    // an error here leaves the run without the span.
    generatedActivities[START_SPAN_ACTIVITY] = async params => {
      try {
        const activityModule = await this.#loadCompiledActivitiesModule(compiledActivitiesPath);
        return startSpan(getMastra(activityModule), params as StartSpanParams);
      } catch {
        return undefined;
      }
    };
    generatedActivities[END_SPAN_ACTIVITY] = async params => {
      try {
        const activityModule = await this.#loadCompiledActivitiesModule(compiledActivitiesPath);
        const { snapshot, ...result } = params as EndSpanParams;
        const observability = getMastra(activityModule)?.observability.getSelectedInstance({
          requestContext: toRequestContext(params),
        });
        endSpan(observability?.rebuildSpan(snapshot), result);
      } catch {}
    };

    return generatedActivities;
  }

  getTemporalWorkerOptions(temporalOutputDir: string): {
    // workflowBundle: WorkerOptions['workflowBundle'];
    workflowsPath: WorkerOptions['workflowsPath'];
    activities: WorkerOptions['activities'];
  } {
    const workflowOutputPath = getGeneratedWorkflowModulePath(temporalOutputDir);
    const activitiesOutputPath = getGeneratedActivitiesModulePath(temporalOutputDir);
    const activityBindings = this.#loadActivityBindings(getActivityBindingsPath(temporalOutputDir));

    return {
      workflowsPath: workflowOutputPath,
      // workflowBundle: {
      //   codePath: workflowOutputPath,
      //   sourceMapPath: `${workflowOutputPath}.map`,
      // },
      activities: this.#generateActivityBindings(activityBindings, activitiesOutputPath),
    };
  }

  async configureWorker(options: WorkerOptions): Promise<WorkerOptions> {
    const augmentedOptions = Object.assign({}, options);
    if (!this.#prebuildPath) {
      this.#prebuildPromise ??= this.#prebuild(this.entryFile, this.projectRoot).catch(error => {
        this.#prebuildPromise = null;
        throw error;
      });
      await this.#prebuildPromise;
    }

    const generatedOptions = this.getTemporalWorkerOptions(this.#prebuildPath!);
    Object.assign(augmentedOptions, generatedOptions, {
      activities: {
        ...options.activities,
        ...generatedOptions.activities,
      },
    });

    return augmentedOptions;
  }
}
