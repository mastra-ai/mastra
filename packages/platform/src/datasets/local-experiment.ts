import type { Agent } from '@mastra/core/agent';
import { runExperiment } from '@mastra/core/datasets';
import type {
  DataItem,
  ExperimentConfig,
  ExperimentEvent,
  ExperimentItemCompletedEvent,
  ExperimentSummary,
  StartExperimentAsyncConfig,
  StartExperimentConfig,
} from '@mastra/core/datasets';
import { MastraError } from '@mastra/core/error';
import type { Mastra } from '@mastra/core/mastra';
import type { DatasetItem } from '@mastra/core/storage';
import { PlatformAgent } from '../agents/platform-agent';
import { refusal, rejectUnsupported } from './http';
import type { PlatformDataset } from './platform-dataset';

/** `startExperiment` options for a Platform dataset: core's, plus an agent instance to run. */
export type PlatformStartExperimentConfig<I = unknown, O = unknown, E = unknown> = StartExperimentConfig<I, O, E> & {
  /**
   * The agent to run on each item, registered in your `Mastra` instance. A managed agent from
   * `project.getAgent(id)` works too: it runs on the Platform, driven and scored from here.
   * Pass either `target` or `task`.
   */
  target?: Agent<any>;
};

/** `startExperimentAsync` options for a Platform dataset. `durable` isn't supported. */
export type PlatformStartExperimentAsyncConfig<I = unknown, O = unknown, E = unknown> = StartExperimentAsyncConfig<
  I,
  O,
  E
> &
  Pick<PlatformStartExperimentConfig<I, O, E>, 'target'>;

/** The summary of an experiment run here and uploaded to the Platform. */
export interface PlatformExperimentSummary extends ExperimentSummary {
  /**
   * Scores that may be missing on the Platform: the scorer failed here, or the Platform couldn't
   * confirm it stored the score (some of those may have been stored). The item's result is saved
   * either way; the scores are in `results`.
   */
  scoreFailures: Array<{ itemId: string; scorerId: string; error: string }>;
  /**
   * How many items' results couldn't be uploaded, even when retried once more after the run. Those
   * items carry `persistenceError` in `results`, with their output and scores, and count as skipped
   * on the Platform: the experiment is finalized either way.
   */
  persistenceFailures: number;
}

type Method = 'startExperiment' | 'startExperimentAsync';
type Config = PlatformStartExperimentAsyncConfig<any, any, any>;
type Started = { experimentId: string; totalItems: number };

/** Uploads failing this many times in a row abort the run: the Platform is likely unreachable. */
const MAX_CONSECUTIVE_UPLOAD_FAILURES = 3;

/**
 * Runs an experiment on this machine with core's runner, against the items of a Platform dataset,
 * and uploads it: the Platform experiment is created when the run starts, each item's result and
 * scores are submitted as it finishes, and the experiment is finalized when the run ends.
 *
 * Resolves once setup succeeded. `started` settles when the Platform experiment exists (or the
 * run ended first); `done` with the summary.
 */
export async function launchLocalExperiment(
  dataset: PlatformDataset,
  defaultMastra: Mastra,
  method: Method,
  config: Config,
): Promise<{ started: Promise<Started>; done: Promise<PlatformExperimentSummary> }> {
  const { target, onEvent: userObserver, durable: _durable, persistence: _persistence, ...runConfig } = config;
  refuseUnsupported(method, config);
  const mastra = target ? registeredMastra(method, target) : defaultMastra;

  const details = await dataset.getDetails();
  const version = config.version ?? details.version;
  const items = (await dataset.listItems({ version })) as DatasetItem[];
  if (items.length === 0) {
    throw new MastraError({
      id: 'EXPERIMENT_NO_ITEMS',
      text: `No items in dataset ${dataset.id} at version ${version}`,
      domain: 'STORAGE',
      category: 'USER',
    });
  }
  if (target instanceof PlatformAgent) refuseToolMocks(method, config, items);

  let created: string | undefined;
  let consecutiveUploadFailures = 0;
  const scoreFailures: PlatformExperimentSummary['scoreFailures'] = [];
  // Items whose upload failed, kept to retry once after the run.
  const failedUploads = new Map<string, { event: ExperimentItemCompletedEvent; error: Error }>();
  let markStarted!: (started: Started) => void;
  let failStart!: (error: unknown) => void;
  const started = new Promise<Started>((resolve, reject) => {
    markStarted = resolve;
    failStart = reject;
  });
  // A synchronous run reads the outcome from `done`.
  started.catch(() => {});

  const submit = async (event: ExperimentItemCompletedEvent) => {
    const { scores } = toScores(event.scores);
    const saved = await dataset.submitExperimentResult({
      experimentId: event.experimentId,
      itemId: event.itemId,
      attempt: 0,
      output: event.output,
      error: toResultError(event.error),
      startedAt: new Date(event.startedAt),
      completedAt: new Date(event.completedAt),
      ...(event.traceId ? { traceId: event.traceId } : {}),
      ...(scores.length > 0 ? { scores } : {}),
    });
    scoreFailures.push(...saved.scoreFailures.map(failure => ({ itemId: event.itemId, ...failure })));
  };

  const upload = async (event: ExperimentItemCompletedEvent) => {
    const { failures } = toScores(event.scores);
    scoreFailures.push(...failures.map(failure => ({ itemId: event.itemId, ...failure })));
    try {
      await submit(event);
      consecutiveUploadFailures = 0;
    } catch (error) {
      // Keep going: the item's output is in the summary, and stopping would throw away paid runs.
      failedUploads.set(event.itemId, { event, error: toError(error) });
      if (++consecutiveUploadFailures >= MAX_CONSECUTIVE_UPLOAD_FAILURES) throw error;
    }
  };

  // One more try for each failed upload, once the run's done: a brief outage may have passed.
  const retryFailedUploads = async () => {
    for (const [itemId, { event }] of failedUploads) {
      try {
        await submit(event);
        failedUploads.delete(itemId);
      } catch (error) {
        failedUploads.set(itemId, { event, error: toError(error) });
      }
    }
  };

  const onEvent = async (event: ExperimentEvent) => {
    if (event.type === 'experiment.run.started') {
      await dataset.createExperiment({
        id: event.experimentId,
        name: config.name,
        description: config.description,
        metadata: withRunner(config.metadata, target),
        provenance: config.provenance,
        grouping: config.grouping,
        version,
      });
      created = event.experimentId;
      markStarted({ experimentId: event.experimentId, totalItems: event.totalItems });
    } else if (event.type === 'experiment.item.completed') {
      await upload(event);
    }
    await userObserver?.(event);
  };

  // Platforms on an older core ignore `status` and record `completed`.
  const finalize = async (status: 'completed' | 'failed') => {
    if (created) await dataset.finalizeExperiment({ experimentId: created, status });
  };

  // The experiment stays running with what was uploaded; the details are what finalizing again needs.
  const notFinalized = (
    experimentId: string,
    status: 'completed' | 'failed',
    finalizeError: unknown,
    runError?: unknown,
  ) =>
    new MastraError(
      {
        id: 'PLATFORM_EXPERIMENT_NOT_FINALIZED',
        domain: 'EVAL',
        category: 'THIRD_PARTY',
        details: { experimentId, status },
        text:
          `Platform experiment ${experimentId} ${runError ? 'failed' : 'ran'}, but it couldn't be finalized ` +
          `(${toError(finalizeError).message}). The results that were uploaded are kept. Once the Platform is ` +
          `reachable, finalize it with finalizeExperiment({ experimentId, status: '${status}' }).`,
      },
      runError ?? finalizeError,
    );

  const done = (async (): Promise<PlatformExperimentSummary> => {
    let summary: ExperimentSummary;
    try {
      summary = await runExperiment(mastra, {
        ...runConfig,
        ...(target ? { targetType: 'agent', targetId: target.id } : {}),
        data: items.map(toDataItem),
        // Results and scores go to the Platform, not to this Mastra's storage.
        persistence: { experiments: 'none', scores: 'none' },
        onEvent,
      });
    } catch (error) {
      failStart(error);
      if (!created) throw error;
      // Close what was uploaded as failed. If that fails too, say so, keeping the run's error as the cause.
      try {
        await finalize('failed');
      } catch (failure) {
        throw notFinalized(created, 'failed', failure, error);
      }
      throw error;
    }
    markStarted({ experimentId: summary.experimentId, totalItems: summary.totalItems });
    await retryFailedUploads();
    // Close the experiment so it doesn't stay running; items not uploaded count as skipped.
    const status = summary.status === 'failed' ? 'failed' : 'completed';
    await finalize(status).catch(error => {
      throw notFinalized(summary.experimentId, status, error);
    });
    // As core reports results its storage couldn't save: the message only, the rest is in the result.
    const results = summary.results.map(result => {
      const failed = failedUploads.get(result.itemId);
      return failed ? { ...result, persistenceError: { message: failed.error.message } } : result;
    });
    return { ...summary, results, persistenceFailures: failedUploads.size, scoreFailures };
  })();

  return { started, done };
}

function refuseUnsupported(method: Method, config: Config) {
  if (config.targetType !== undefined || config.targetId !== undefined) {
    throw refusal(
      `${method}: targetType and targetId are not supported by Mastra Platform datasets. Pass the agent itself as ` +
        '`target`: for a managed agent, get it with `await project.getAgent(id)` and register it in ' +
        '`new Mastra({ agents })`. To run a managed agent on the Platform instead, start the experiment from the Platform UI.',
      { code: 'PLATFORM_DATASETS_UNSUPPORTED_OPTION', method, options: ['targetType', 'targetId'] },
    );
  }
  // Results always go to the Platform, and a run here can't outlive this process.
  rejectUnsupported(method, config, ['persistence', 'durable']);
  if (!config.target === !config.task) {
    throw refusal(`${method}: pass exactly one of \`target\` (an agent) or \`task\` (a function)`, {
      code: 'PLATFORM_DATASETS_UNSUPPORTED_OPTION',
      method,
      options: config.target ? ['target', 'task'] : [],
    });
  }
  // A managed agent runs on the Platform, which doesn't take these per-run overrides.
  if (config.target instanceof PlatformAgent) {
    rejectUnsupported(`${method} with a managed agent`, config, ['agentModel', 'agentVersion', 'versions']);
    if (config.unmockedToolPolicy === 'deny') {
      throw refusal(
        `${method} with a managed agent: unmockedToolPolicy 'deny' is not supported; the Platform runs the agent's tools`,
        { code: 'PLATFORM_DATASETS_UNSUPPORTED_OPTION', method, options: ['unmockedToolPolicy'] },
      );
    }
  }
}

/** Tool mocks act on a local run; a managed agent would run its real tools instead. */
function refuseToolMocks(method: Method, config: Config, items: DatasetItem[]) {
  const mocked = items.filter(item => item.toolMocks?.length || (item.unmockedToolPolicy ?? undefined) === 'deny');
  if (mocked.length === 0) return;
  throw refusal(
    `${method} with a managed agent: ${mocked.length} item(s) declare toolMocks or unmockedToolPolicy 'deny', which ` +
      `the Platform can't apply to agent ${config.target!.id}; it runs the agent's real tools`,
    { code: 'PLATFORM_DATASETS_UNSUPPORTED_OPTION', method, options: ['toolMocks'] },
  );
}

/** The `Mastra` the agent is registered in; its scorers, storage and observability are used for the run. */
function registeredMastra(method: Method, agent: Agent<any>): Mastra {
  const mastra = agent.getMastraInstance();
  let registered: unknown;
  try {
    registered = mastra?.getAgentById(agent.id);
  } catch {
    registered = undefined;
  }
  if (!mastra || registered !== agent) {
    throw refusal(
      `${method}: agent ${agent.id} is not registered in a Mastra instance. Register it with ` +
        '`new Mastra({ agents: { ... } })`, or pass `task: ({ input }) => agent.generate(input)` instead of `target`.',
      { code: 'PLATFORM_DATASETS_UNSUPPORTED_OPTION', method, options: ['target'] },
    );
  }
  return mastra;
}

function toDataItem(item: DatasetItem): DataItem {
  // Items' `scorerIds` name scorers stored on the Platform, which don't run here.
  return {
    id: item.id,
    input: item.input,
    groundTruth: item.groundTruth,
    expectedTrajectory: (item.expectedTrajectory ?? undefined) as DataItem['expectedTrajectory'],
    metadata: item.metadata ?? undefined,
    requestContext: item.requestContext ?? undefined,
    toolMocks: (item.toolMocks ?? undefined) as DataItem['toolMocks'],
    unmockedToolPolicy: item.unmockedToolPolicy ?? undefined,
  };
}

/** Records what ran under `metadata.mastra`, unless the caller set that key. */
function withRunner(metadata: Record<string, unknown> | undefined, target: Agent<any> | undefined) {
  if (metadata && 'mastra' in metadata) return metadata;
  return {
    ...metadata,
    mastra: { runner: 'local', targetType: target ? 'agent' : 'task', ...(target ? { targetId: target.id } : {}) },
  };
}

type ScoreJson = { scorerId?: unknown; scorerName?: unknown; score?: unknown; reason?: unknown; error?: unknown };

function toScores(json: ExperimentItemCompletedEvent['scores']) {
  const scores: { scorerId: string; scorerName?: string; score: number; reason?: string }[] = [];
  const failures: { scorerId: string; error: string }[] = [];
  for (const entry of Array.isArray(json) ? (json as ScoreJson[]) : []) {
    if (typeof entry.scorerId !== 'string') continue;
    if (typeof entry.score === 'number') {
      scores.push({
        scorerId: entry.scorerId,
        ...(typeof entry.scorerName === 'string' ? { scorerName: entry.scorerName } : {}),
        score: entry.score,
        ...(typeof entry.reason === 'string' ? { reason: entry.reason } : {}),
      });
    } else if (typeof entry.error === 'string') {
      failures.push({ scorerId: entry.scorerId, error: entry.error });
    }
    // Neither: the scorer declared the item not scorable, so there's no score to store.
  }
  return { scores, failures };
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function toResultError(json: ExperimentItemCompletedEvent['error']) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const { message, stack, code } = json;
  return {
    message: typeof message === 'string' ? message : 'Unknown error',
    ...(typeof stack === 'string' ? { stack } : {}),
    ...(typeof code === 'string' ? { code } : {}),
  };
}
