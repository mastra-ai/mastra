import { Dataset } from '@mastra/core/datasets';
import type { Mastra } from '@mastra/core/mastra';
import type {
  DatasetItem,
  DatasetItemPayload,
  DatasetItemRow,
  DatasetRecord,
  DatasetVersion,
  Experiment,
  ExperimentProvenance,
  ExperimentResult,
  ExperimentResultStatus,
  ExperimentStatus,
  ListDatasetItemsInput,
  ListDatasetItemsOutput,
  ListExperimentResultsInput,
  ListExperimentResultsOutput,
  ListExperimentsInput,
  ListExperimentsOutput,
  PaginationInfo,
  TargetType,
  UpdateDatasetInput,
  UpdateDatasetItemInput,
  UpdateExperimentResultInput,
} from '@mastra/core/storage';
import { isZodType } from '@mastra/core/utils';
import { zodToJsonSchema } from '@mastra/core/utils/zod-to-json';
import { MastraPlatformError } from '../provisioning/index';
import type { DatasetsHttp } from './http';
import {
  DATASET_DATES,
  datasetPath,
  EXPERIMENT_DATES,
  RESULT_DATES,
  SCORES_NOT_STORED_DETAIL,
  VERSION_DATES,
  isNotFound,
  notFound,
  readAllPages,
  rejectUnsupported,
  revive,
  unsupportedMethod,
} from './http';
import { launchLocalExperiment } from './local-experiment';
import type {
  PlatformExperimentSummary,
  PlatformStartExperimentAsyncConfig,
  PlatformStartExperimentConfig,
} from './local-experiment';

type ItemsPage = { items: object[]; pagination: PaginationInfo };

const SCORES_UNCONFIRMED_ERROR = "The Platform couldn't confirm this score was stored";

function scoresUnconfirmed(error: unknown): boolean {
  return (
    error instanceof MastraPlatformError &&
    error.status === 502 &&
    (error.body as { detail?: unknown } | undefined)?.detail === SCORES_NOT_STORED_DETAIL
  );
}

function toJsonSchema(schema: unknown): Record<string, unknown> | null | undefined {
  if (schema === undefined || schema === null) return schema;
  return isZodType(schema) ? (zodToJsonSchema(schema) as Record<string, unknown>) : (schema as Record<string, unknown>);
}

/**
 * A Mastra Platform dataset with the same methods as core's `Dataset`. Reads and writes go to the
 * project's datasets over HTTP. Run an experiment here with {@link startExperiment}, or drive one
 * yourself: create it, submit each item's result, and finalize it. Get one from `project.datasets.get({ id })` or `project.datasets.create(...)`.
 */
export class PlatformDataset extends Dataset {
  readonly #http: DatasetsHttp;
  readonly #mastra: Mastra;

  /** @internal Use `project.datasets.get({ id })`. */
  constructor(id: string, http: DatasetsHttp, mastra: Mastra) {
    // Core's Dataset reads storage from `mastra`; every method is overridden, so it never does. Inline
    // `task` experiments run against it.
    super(id, mastra);
    this.#http = http;
    this.#mastra = mastra;
  }

  // ---------------------------------------------------------------------------
  // Details and items
  // ---------------------------------------------------------------------------

  override async getDetails(): Promise<DatasetRecord> {
    const record = await this.#http.get<object | null>(datasetPath(this.id)).catch(error => {
      if (isNotFound(error)) throw notFound('DATASET_NOT_FOUND', `Dataset not found: ${this.id}`, error);
      throw error;
    });
    if (!record) throw notFound('DATASET_NOT_FOUND', `Dataset not found: ${this.id}`, undefined);
    return revive<DatasetRecord>(record, DATASET_DATES);
  }

  override async update(
    input: Omit<UpdateDatasetInput, 'id' | 'inputSchema' | 'groundTruthSchema'> & {
      inputSchema?: unknown;
      groundTruthSchema?: unknown;
    },
  ): Promise<DatasetRecord> {
    rejectUnsupported('update', input, ['filters']);
    const { inputSchema, groundTruthSchema, ...rest } = input;
    const record = await this.#http.send<object>(
      'PATCH',
      datasetPath(this.id),
      {
        ...rest,
        ...(inputSchema !== undefined ? { inputSchema: toJsonSchema(inputSchema) } : {}),
        ...(groundTruthSchema !== undefined ? { groundTruthSchema: toJsonSchema(groundTruthSchema) } : {}),
      },
      { idempotent: true },
    );
    return revive<DatasetRecord>(record, DATASET_DATES);
  }

  override async addItem(input: DatasetItemPayload): Promise<DatasetItem> {
    const item = await this.#http.send<object>('POST', datasetPath(this.id, 'items'), input);
    return revive<DatasetItem>(item, DATASET_DATES);
  }

  override async addItems(input: { items: DatasetItemPayload[] }): Promise<DatasetItem[]> {
    // Items with an `externalId` are added once per dataset, so a batch where every item has one can be retried.
    const { items } = await this.#http.send<{ items: object[] }>(
      'POST',
      datasetPath(this.id, 'items', 'batch'),
      { items: input.items },
      { idempotent: input.items.every(item => !!item.externalId) },
    );
    return items.map(item => revive<DatasetItem>(item, DATASET_DATES));
  }

  override async getItem(args: { itemId: string; version?: number }): Promise<DatasetItem | null> {
    try {
      const item =
        args.version === undefined
          ? await this.#http.get<object | null>(datasetPath(this.id, 'items', args.itemId))
          : await this.#http.get<object | null>(datasetPath(this.id, 'items', args.itemId, 'versions', args.version));
      return item ? revive<DatasetItem>(item, DATASET_DATES) : null;
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  override async listItems(args?: {
    version?: number;
    page?: number;
    perPage?: number;
    search?: string;
    orderBy?: ListDatasetItemsInput['orderBy'];
  }): Promise<DatasetItem[] | ListDatasetItemsOutput> {
    const onlyVersion =
      args?.version !== undefined && args.search === undefined && args.page === undefined && args.perPage === undefined;
    // Like core, a version on its own returns every item at that version as an array.
    if (onlyVersion) return this.#itemsAt(args.version!, args.orderBy);

    const result = await this.#http.get<ItemsPage>(datasetPath(this.id, 'items'), {
      page: args?.page ?? 0,
      perPage: args?.perPage ?? 20,
      ...(args?.version !== undefined ? { version: args.version } : {}),
      ...(args?.search ? { search: args.search } : {}),
      ...(args?.orderBy ? { orderBy: args.orderBy } : {}),
    });
    return {
      items: result.items.map(item => revive<DatasetItem>(item, DATASET_DATES)),
      pagination: result.pagination,
    };
  }

  async #itemsAt(version: number, orderBy?: ListDatasetItemsInput['orderBy']): Promise<DatasetItem[]> {
    return readAllPages(async (page, perPage) => {
      const result = await this.#http.get<ItemsPage>(datasetPath(this.id, 'items'), {
        version,
        page,
        perPage,
        ...(orderBy ? { orderBy } : {}),
      });
      return {
        rows: result.items.map(item => revive<DatasetItem>(item, DATASET_DATES)),
        pagination: result.pagination,
      };
    });
  }

  override async updateItem(
    input: { itemId: string } & Omit<UpdateDatasetItemInput, 'id' | 'datasetId' | 'filters'>,
  ): Promise<DatasetItem> {
    const { itemId, ...rest } = input;
    const item = await this.#http.send<object>('PATCH', datasetPath(this.id, 'items', itemId), rest);
    return revive<DatasetItem>(item, DATASET_DATES);
  }

  override async deleteItem(args: { itemId: string }): Promise<void> {
    await this.#http.send('DELETE', datasetPath(this.id, 'items', args.itemId));
  }

  override async purgeItem(args: { itemId: string }): Promise<void> {
    await this.#http.send('DELETE', datasetPath(this.id, 'items', args.itemId, 'purge'));
  }

  override async deleteItems(args: { itemIds: string[] }): Promise<void> {
    await this.#http.send('DELETE', datasetPath(this.id, 'items', 'batch'), { itemIds: args.itemIds });
  }

  // ---------------------------------------------------------------------------
  // Versions
  // ---------------------------------------------------------------------------

  override async listVersions(args?: { page?: number; perPage?: number }): Promise<{
    versions: DatasetVersion[];
    pagination: { total: number; page: number; perPage: number | false; hasMore: boolean };
  }> {
    const result = await this.#http.get<{ versions: object[]; pagination: PaginationInfo }>(
      datasetPath(this.id, 'versions'),
      { page: args?.page ?? 0, perPage: args?.perPage ?? 20 },
    );
    return {
      versions: result.versions.map(version => revive<DatasetVersion>(version, VERSION_DATES)),
      pagination: result.pagination,
    };
  }

  override async getItemHistory(args: { itemId: string }): Promise<DatasetItemRow[]> {
    const { history } = await this.#http.get<{ history: object[] }>(
      datasetPath(this.id, 'items', args.itemId, 'history'),
    );
    return history.map(row => revive<DatasetItemRow>(row, DATASET_DATES)).filter(row => row.datasetId === this.id);
  }

  // ---------------------------------------------------------------------------
  // Experiments
  // ---------------------------------------------------------------------------

  override async listExperiments(args?: {
    targetType?: TargetType;
    targetId?: string;
    agentVersion?: string;
    status?: ExperimentStatus;
    experimentSetId?: string;
    comparisonId?: string;
    variantId?: string;
    trialIndex?: number;
    filters?: { organizationId?: string; projectId?: string };
    page?: number;
    perPage?: number;
    orderBy?: ListExperimentsInput['orderBy'];
  }): Promise<ListExperimentsOutput> {
    rejectUnsupported('listExperiments', args, ['agentVersion', 'status', 'filters']);
    const { page = 0, perPage = 20, agentVersion: _a, status: _s, filters: _f, ...query } = args ?? {};
    const result = await this.#http.get<{ experiments: object[]; pagination: PaginationInfo }>(
      datasetPath(this.id, 'experiments'),
      { ...query, page, perPage },
    );
    return {
      experiments: result.experiments.map(experiment => revive<Experiment>(experiment, EXPERIMENT_DATES)),
      pagination: result.pagination,
    };
  }

  override async getExperiment(args: { experimentId: string }): Promise<Experiment | null> {
    try {
      const experiment = await this.#http.get<object | null>(datasetPath(this.id, 'experiments', args.experimentId));
      const revived = experiment && revive<Experiment>(experiment, EXPERIMENT_DATES);
      return revived?.datasetId === this.id ? revived : null;
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  override async updateExperiment(args: {
    experimentId: string;
    name?: string;
    description?: string;
    metadata?: Record<string, unknown>;
  }): Promise<Experiment> {
    const { experimentId, ...body } = args;
    const experiment = await this.#withExperiment(experimentId, () =>
      this.#http.send<object>('PATCH', datasetPath(this.id, 'experiments', experimentId), body, { idempotent: true }),
    );
    return revive<Experiment>(experiment, EXPERIMENT_DATES);
  }

  override async listExperimentResults(args: {
    experimentId: string;
    traceId?: string;
    status?: ExperimentResultStatus;
    tags?: string[];
    filters?: { organizationId?: string; projectId?: string };
    page?: number;
    perPage?: number;
    orderBy?: ListExperimentResultsInput['orderBy'];
  }): Promise<ListExperimentResultsOutput> {
    rejectUnsupported('listExperimentResults', args, ['traceId', 'filters']);
    const result = await this.#withExperiment(args.experimentId, () =>
      this.#http.get<{ results: object[]; pagination: PaginationInfo }>(
        datasetPath(this.id, 'experiments', args.experimentId, 'results'),
        {
          page: args.page ?? 0,
          perPage: args.perPage ?? 20,
          ...(args.status ? { status: args.status } : {}),
          ...(args.tags ? { tags: args.tags } : {}),
          ...(args.orderBy ? { orderBy: args.orderBy } : {}),
        },
      ),
    );
    return {
      results: result.results.map(row => revive<ExperimentResult>(row, RESULT_DATES)),
      pagination: result.pagination,
    };
  }

  override async updateExperimentResult(
    input: UpdateExperimentResultInput & { experimentId: string },
  ): Promise<ExperimentResult> {
    const { id, experimentId, ...body } = input;
    const result = await this.#withExperiment(experimentId, () =>
      this.#http.send<object>('PATCH', datasetPath(this.id, 'experiments', experimentId, 'results', id), body, {
        idempotent: true,
      }),
    );
    return revive<ExperimentResult>(result, RESULT_DATES);
  }

  override async deleteExperiment(args: { experimentId: string }): Promise<void> {
    await this.#withExperiment(args.experimentId, () =>
      this.#http.send('DELETE', datasetPath(this.id, 'experiments', args.experimentId)),
    );
  }

  /** Runs a call on one of this dataset's experiments, turning a 404 into core's not-found error. */
  async #withExperiment<T>(experimentId: string, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (isNotFound(error)) throw notFound('EXPERIMENT_NOT_FOUND', `Experiment not found: ${experimentId}`, error);
      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // Experiments whose results come from this process
  // ---------------------------------------------------------------------------

  /**
   * Creates an experiment that you fill in with {@link submitExperimentResult} and close with
   * {@link finalizeExperiment}. Pass `id` to make retried creates return the same experiment.
   *
   * Platform experiments created from code have no target: the Platform can't run your local agent
   * or workflow, so `targetType`, `targetId` and `scorers` are refused. Record what ran in
   * `metadata` or `provenance` instead.
   */
  override async createExperiment(args?: {
    id?: string;
    targetType?: TargetType;
    targetId?: string;
    scorers?: string[];
    name?: string;
    description?: string;
    metadata?: Record<string, unknown>;
    provenance?: ExperimentProvenance;
    grouping?: { experimentSetId?: string; comparisonId?: string; variantId?: string; trialIndex?: number };
    version?: number;
  }): Promise<{
    experimentId: string;
    status: ExperimentStatus;
    totalItems: number;
    datasetVersion: number;
    startedAt: Date | null;
  }> {
    rejectUnsupported('createExperiment', args, ['targetType', 'targetId', 'scorers']);
    const { targetType: _t, targetId: _i, scorers: _s, ...body } = args ?? {};
    const created = await this.#http.send<{
      experimentId: string;
      status: ExperimentStatus;
      totalItems: number;
      datasetVersion: number | null;
      startedAt: string | null;
    }>('POST', datasetPath(this.id, 'experiments'), { ...body, start: false }, { idempotent: body.id !== undefined });
    return {
      experimentId: created.experimentId,
      status: created.status,
      totalItems: created.totalItems,
      datasetVersion: created.datasetVersion ?? 0,
      startedAt: created.startedAt ? new Date(created.startedAt) : null,
    };
  }

  /**
   * Saves one item's result. Scores go to the project's observability, where Studio reads them, so
   * the project needs observability on; `completedAt` is required with scores, and at most 50 are
   * accepted per result.
   *
   * The result is saved before its scores. If the Platform can't confirm the scores were stored, the
   * call still resolves: it reads back, without writing again, the row currently stored for this
   * item and attempt, and lists every scorer submitted in this call in `scoreFailures`; some of those
   * scores may have been stored. If another submission for the same item and attempt replaced the
   * row in the meantime, the returned row is that submission's, while `scoreFailures` still describes
   * this call's scores. Resubmitting the
   * result sends the same score ids, since they're derived from the experiment, item, attempt and scorer.
   */
  override async submitExperimentResult(args: {
    experimentId: string;
    itemId: string;
    attempt?: number;
    input?: unknown;
    output?: unknown;
    groundTruth?: unknown;
    error?: { message: string; stack?: string; code?: string } | null;
    startedAt?: Date;
    completedAt?: Date;
    traceId?: string;
    scores?: {
      scorerId: string;
      scorerName?: string;
      score: number;
      reason?: string;
      metadata?: Record<string, unknown>;
    }[];
  }): Promise<ExperimentResult & { scoreFailures: Array<{ scorerId: string; error: string }> }> {
    const { experimentId, ...body } = args;
    const path = datasetPath(this.id, 'experiments', experimentId, 'results');
    try {
      const result = await this.#withExperiment(experimentId, () =>
        this.#http.send<object>('POST', path, body, { idempotent: true }),
      );
      // The Platform publishes scores itself after core's handler saved the row, so any
      // `scoreFailures` in the response doesn't cover them; a 200 means they were stored.
      return { ...revive<ExperimentResult>(result, RESULT_DATES), scoreFailures: [] };
    } catch (error) {
      if (!body.scores?.length || !scoresUnconfirmed(error)) throw error;
      // The row was saved before the scores were published. Read it back rather than writing again,
      // so its timestamps stay as saved and the read works even if the experiment was finalized since.
      // Nothing ties a row to a submission, so a concurrent submission for the same item and attempt
      // may have replaced it; we return whatever is stored now (documented above).
      const saved = await this.#findResult(experimentId, body.itemId, body.attempt ?? 0);
      if (!saved) throw error;
      return {
        ...saved,
        scoreFailures: body.scores.map(score => ({ scorerId: score.scorerId, error: SCORES_UNCONFIRMED_ERROR })),
      };
    }
  }

  async #findResult(experimentId: string, itemId: string, attempt: number): Promise<ExperimentResult | undefined> {
    const path = datasetPath(this.id, 'experiments', experimentId, 'results');
    for (let page = 0; ; page++) {
      const { results, pagination } = await this.#http.get<{ results: object[]; pagination: PaginationInfo }>(path, {
        page,
        perPage: 100,
      });
      const row = results
        .map(result => revive<ExperimentResult>(result, RESULT_DATES))
        .find(result => result.itemId === itemId && result.attempt === attempt);
      if (row) return row;
      if (!pagination.hasMore || results.length === 0) return undefined;
    }
  }

  override async finalizeExperiment(args: {
    experimentId: string;
    status?: 'completed' | 'failed';
  }): Promise<Experiment> {
    const experiment = await this.#withExperiment(args.experimentId, () =>
      this.#http.send<object>(
        'POST',
        datasetPath(this.id, 'experiments', args.experimentId, 'finalize'),
        args.status ? { status: args.status } : {},
        {
          idempotent: true,
        },
      ),
    );
    return revive<Experiment>(experiment, EXPERIMENT_DATES);
  }

  // ---------------------------------------------------------------------------
  // Experiments run here and uploaded
  // ---------------------------------------------------------------------------

  /**
   * Runs an experiment on this machine over the dataset's items and saves it on the Platform.
   * Pass a `target` agent registered in your `Mastra` (a managed agent from `project.getAgent(id)`
   * works too) or an inline `task`. Scorers run here; concurrency, timeouts and retries apply here.
   *
   * The Platform experiment is created when the run starts, each item's result and scores are
   * uploaded as the item finishes, and the experiment is finalized at the end. A failed upload
   * doesn't stop the run: the item gets `persistenceError`, counts in `persistenceFailures`, and
   * shows as skipped on the Platform. When the experiment can't be finalized, throws
   * `PLATFORM_EXPERIMENT_NOT_FINALIZED`; pass its `details` (`experimentId` and `status`) to
   * `finalizeExperiment` to retry. Uploads run one at a time, even with `maxConcurrency` above 1.
   */
  override async startExperiment<I = unknown, O = unknown, E = unknown>(
    config: PlatformStartExperimentConfig<I, O, E>,
  ): Promise<PlatformExperimentSummary> {
    const { done } = await launchLocalExperiment(this, this.#mastra, 'startExperiment', config);
    return done;
  }

  /**
   * Like {@link startExperiment}, but resolves once the Platform experiment exists, with its ID.
   * The run continues in this process; a failure after it started is logged.
   */
  override async startExperimentAsync<I = unknown, O = unknown, E = unknown>(
    config: PlatformStartExperimentAsyncConfig<I, O, E>,
  ): Promise<{ experimentId: string; status: 'pending'; totalItems: number }> {
    const { started, done } = await launchLocalExperiment(this, this.#mastra, 'startExperimentAsync', config);
    const logger = (config.target?.getMastraInstance() ?? this.#mastra).getLogger();
    done.catch(error => logger?.error(`Experiment on dataset ${this.id} failed`, { error }));
    const { experimentId, totalItems } = await started;
    return { experimentId, status: 'pending', totalItems };
  }

  // ---------------------------------------------------------------------------
  // Not available on the Platform
  // ---------------------------------------------------------------------------

  /** Not supported: run every item with {@link startExperiment}, or run it yourself and save it with {@link submitExperimentResult}. */
  override async runExperimentItem(..._args: Parameters<Dataset['runExperimentItem']>): Promise<never> {
    throw unsupportedMethod(
      'runExperimentItem',
      'Run every item with startExperiment, or run the item yourself and save it with submitExperimentResult.',
    );
  }
}
