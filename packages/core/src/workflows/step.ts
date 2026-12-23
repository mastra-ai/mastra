import type { ActorSignal } from '../auth/ee';
import type { MastraScorers } from '../evals';
import type { PubSub } from '../events';
import type { Mastra } from '../mastra';
import type { ObservabilityContext } from '../observability';
import type { RequestContext } from '../request-context';
import type { InferStandardSchemaOutput, StandardSchemaWithJSON } from '../schema';
import type { ToolStream } from '../tools/stream';
import type { DynamicArgument } from '../types';
import type { PUBSUB_SYMBOL, STREAM_FORMAT_SYMBOL } from './constants';
import type { OutputWriter, StepResult, StepMetadata } from './types';
import type { Workflow } from './workflow';

export type SuspendOptions = {
  resumeLabel?: string | string[];
} & Record<string, any>;

// Create a unique symbol that only exists at the type level
declare const SuspendBrand: unique symbol;

// Create a branded type that can ONLY be produced by suspend()
export type InnerOutput = void & { readonly [SuspendBrand]: never };

export type ExecuteFunctionParams<
  TState,
  TStepInput,
  TStepOutput,
  TResume,
  TSuspend,
  EngineType,
  TRequestContext extends Record<string, any> | unknown = unknown,
> = Partial<ObservabilityContext> & {
  runId: string;
  resourceId?: string;
  workflowId: string;
  mastra: Mastra;
  requestContext: RequestContext<TRequestContext>;
  actor?: ActorSignal;
  inputData: TStepInput;
  /** The run's state. On runs with `storageVersion: 2`, reading it throws: use `await getState()` instead. */
  state: TState;
  /** Resolves to the run's state, or only its named top-level keys, with this step's `setState` changes. */
  getState(): Promise<unknown extends TState ? Record<string, any> : TState>;
  getState<K extends (unknown extends TState ? string : keyof TState & string)>(
    keys: readonly K[],
  ): Promise<unknown extends TState ? Record<string, any> : Pick<TState, K & keyof TState>>;
  setState(state: TState): Promise<void>;
  /**
   * Merges the top-level keys it's given into the run's state and validates the merged state.
   * Keys you don't pass keep their current value; a key set to `undefined` is removed.
   */
  updateState(state: Partial<TState>): Promise<void>;
  resumeData?: TResume;
  suspendData?: TSuspend;
  retryCount: number;
  getInitData<T>(): T extends Workflow<any, any, any, any, any, any, any, any>
    ? InferStandardSchemaOutput<T['inputSchema']>
    : T;
  /**
   * @deprecated Use `await getStepResultAsync(step)` instead. `getStepResult` will be removed in a future major release.
   */
  getStepResult<TOutput>(step: string): TOutput;
  /**
   * @deprecated Use `await getStepResultAsync(step)` instead. `getStepResult` will be removed in a future major release.
   */
  getStepResult<TStep extends Step<string, any, any, any, any, any, EngineType>>(
    step: TStep,
  ): InferStandardSchemaOutput<TStep['outputSchema']>;
  getStepResultAsync<TOutput>(step: string): Promise<TOutput>;
  getStepResultAsync<TStep extends Step<string, any, any, any, any, any, EngineType>>(
    step: TStep,
  ): Promise<InferStandardSchemaOutput<TStep['outputSchema']>>;
  suspend: unknown extends TSuspend
    ? (suspendPayload?: TSuspend, suspendOptions?: SuspendOptions) => InnerOutput | Promise<InnerOutput>
    : (suspendPayload: TSuspend, suspendOptions?: SuspendOptions) => InnerOutput | Promise<InnerOutput>;
  bail(result: TStepOutput): InnerOutput;
  bail<T>(
    result: T extends Workflow<any, any, any, any, any, infer TWorkflowOutput, any, any> ? TWorkflowOutput : T,
  ): InnerOutput;
  abort(): InnerOutput;
  resume?: {
    steps: string[];
    resumePayload: TResume;
  };
  restart?: boolean;
  [PUBSUB_SYMBOL]: PubSub;
  [STREAM_FORMAT_SYMBOL]: 'legacy' | 'vnext' | undefined;
  engine: EngineType;
  abortSignal: AbortSignal;
  writer: ToolStream;
  outputWriter?: OutputWriter;
  validateSchemas?: boolean;
};

export type ConditionFunctionParams<
  TState,
  TStepInput,
  TStepOutput,
  TResumeSchema,
  TSuspendSchema,
  EngineType,
  TRequestContext extends Record<string, any> | unknown = unknown,
> = Omit<
  ExecuteFunctionParams<TState, TStepInput, TStepOutput, TResumeSchema, TSuspendSchema, EngineType, TRequestContext>,
  'setState' | 'updateState' | 'suspend'
>;

export type ExecuteFunction<
  TState,
  TStepInput,
  TStepOutput,
  TResumeSchema,
  TSuspendSchema,
  EngineType,
  TRequestContext extends Record<string, any> | unknown = unknown,
> = (
  params: ExecuteFunctionParams<
    TState,
    TStepInput,
    TStepOutput,
    TResumeSchema,
    TSuspendSchema,
    EngineType,
    TRequestContext
  >,
) => Promise<TStepOutput | InnerOutput>;

export type ConditionFunction<
  TState,
  TStepInput,
  TStepOutput,
  TResumeSchema,
  TSuspendSchema,
  EngineType,
  TRequestContext extends Record<string, any> | unknown = unknown,
> = (
  params: ConditionFunctionParams<
    TState,
    TStepInput,
    TStepOutput,
    TResumeSchema,
    TSuspendSchema,
    EngineType,
    TRequestContext
  >,
) => Promise<boolean>;

export type LoopConditionFunction<
  TState,
  TStepInput,
  TStepOutput,
  TResumeSchema,
  TSuspendSchema,
  EngineType,
  TRequestContext extends Record<string, any> | unknown = unknown,
> = (
  params: ConditionFunctionParams<
    TState,
    TStepInput,
    TStepOutput,
    TResumeSchema,
    TSuspendSchema,
    EngineType,
    TRequestContext
  > & {
    iterationCount: number;
  },
) => Promise<boolean>;

// Define a Step interface
export interface Step<
  TStepId extends string = string,
  TState = unknown,
  TInput = unknown,
  TOutput = unknown,
  TResume = unknown,
  TSuspend = unknown,
  TEngineType = any,
  TRequestContext extends Record<string, any> | unknown = unknown,
> {
  id: TStepId;
  description?: string;
  inputSchema: StandardSchemaWithJSON<TInput>;
  outputSchema: StandardSchemaWithJSON<TOutput>;
  resumeSchema?: StandardSchemaWithJSON<TResume>;
  suspendSchema?: StandardSchemaWithJSON<TSuspend>;
  stateSchema?: StandardSchemaWithJSON<TState>;
  /**
   * Optional schema for validating request context values.
   * When provided, the request context will be validated against this schema before step execution.
   */
  requestContextSchema?: StandardSchemaWithJSON<TRequestContext>;
  execute: ExecuteFunction<TState, TInput, TOutput, TResume, TSuspend, TEngineType, TRequestContext>;
  scorers?: DynamicArgument<MastraScorers>;
  retries?: number;
  component?: string;
  metadata?: StepMetadata;
  /** For a step created from a processor, the processor's own id. Kept when the step id is changed. */
  processorId?: string;
}

export const getStepResult = (stepResults: Record<string, StepResult<any, any, any, any>>, step: any) => {
  let result;

  if (typeof step === 'string') {
    result = stepResults[step];
  } else {
    if (!step?.id) {
      return null;
    }

    result = stepResults[step.id];
  }

  return result?.status === 'success' ? result.output : null;
};

export const getStepResultAsync = async (stepResults: Record<string, StepResult<any, any, any, any>>, step: any) =>
  getStepResult(stepResults, step);
