/**
 * Workflow factory functions.
 *
 * These live in their own module so they can statically import both the base
 * `Workflow` class and the evented `createWorkflow` factory without creating
 * an ESM init-time cycle.  The cycle used to be:
 *
 *   workflow.ts  →  agent/agent.ts  →  workflow.ts
 *
 * (workflow.ts needed the Agent class for instanceof checks, and agent.ts
 * needed createWorkflow from workflow.ts.)
 *
 * By keeping the Workflow class in `workflow.ts` and the factories here,
 * neither module needs to import the other's runtime dependencies.
 */
import { ConsoleLogger } from '../logger';
import type { InferPublicSchema, PublicSchema } from '../schema';
import { createWorkflow as createEventedWorkflowImpl } from './evented/workflow';
import type { Step } from './step';
import type {
  CreateWorkflowParams,
  DefaultEngineType,
  InferSchemaOutput,
  InferWorkflowInput,
  InferWorkflowRequestContext,
} from './types';
import { Workflow } from './workflow';

/**
 * Creates a workflow for composing typed steps. Declaring a `schedule`
 * registers cron fires with the Mastra scheduler. It also switches the
 * workflow to the evented engine, but only when the `MASTRA_WORKERS`
 * environment variable is set (split-worker deployments); otherwise the
 * engine does not change.
 *
 * @example
 * `yourStep` is a configured step with string input and output.
 * ```typescript
 * import { createWorkflow } from '@mastra/core/workflows';
 * import { z } from 'zod';
 *
 * const workflow = createWorkflow({
 *   id: 'greeting',
 *   inputSchema: z.string(),
 *   outputSchema: z.string(),
 * }).then(yourStep).commit();
 * ```
 *
 * @see For documentation bundled with your installed package, locate
 * `@mastra/core/package.json` with your project's resolver or package-manager
 * tooling, then read `dist/docs/SKILL.md` from that package root and follow its
 * reference links. Use package-manager tools for virtual or archived packages.
 *
 * @see [Workflow documentation](https://mastra.ai/docs/workflows/overview)
 * if packaged docs are unavailable.
 */
export function createWorkflow<
  TWorkflowId extends string = string,
  TInputSchema extends PublicSchema<any> = PublicSchema<any>,
  TOutputSchema extends PublicSchema<any> = PublicSchema<any>,
  TStateSchema extends PublicSchema<any> | undefined = undefined,
  TSteps extends Step<string, any, any, any, any, any, DefaultEngineType>[] = Step[],
  TRequestContextSchema extends PublicSchema<any> | undefined = undefined,
  TStorageVersion extends 1 | 2 = 1,
>(
  params: CreateWorkflowParams<
    TWorkflowId,
    TStateSchema,
    TInputSchema,
    TOutputSchema,
    TSteps,
    TRequestContextSchema,
    TStorageVersion
  >,
) {
  // Any non-empty MASTRA_WORKERS, including `false` on the API process, marks a
  // split-worker deployment, where every process must pick the same engine.
  if (params.schedule !== undefined && process.env.MASTRA_WORKERS?.trim()) {
    new ConsoleLogger({ level: 'warn' }).warn(
      `Workflow "${params.id}" declares \`schedule\` and MASTRA_WORKERS is set, so it runs on the evented engine for split-worker scheduling. This requires storage that supports concurrent updates. To keep the default engine, unset MASTRA_WORKERS on every process; to make the choice explicit, import createWorkflow from @mastra/core/workflows/evented.`,
    );
    return createEventedWorkflow(params);
  }
  return new Workflow<
    DefaultEngineType,
    TSteps,
    TWorkflowId,
    InferSchemaOutput<TStateSchema>,
    InferPublicSchema<TInputSchema>,
    InferPublicSchema<TOutputSchema>,
    InferPublicSchema<TInputSchema>,
    InferWorkflowRequestContext<TRequestContextSchema>,
    TStorageVersion,
    InferWorkflowInput<TInputSchema>
  >(params as any);
}

/**
 * @internal Build a workflow on the evented execution engine.
 *
 * Used by internal code (agentic loop, prepare-stream) that always needs the
 * evented engine.
 */
export function createEventedWorkflow<
  TWorkflowId extends string = string,
  TInputSchema extends PublicSchema<any> = PublicSchema<any>,
  TOutputSchema extends PublicSchema<any> = PublicSchema<any>,
  TStateSchema extends PublicSchema<any> | undefined = undefined,
  TSteps extends Step<string, any, any, any, any, any, DefaultEngineType>[] = Step[],
  TRequestContextSchema extends PublicSchema<any> | undefined = undefined,
  TStorageVersion extends 1 | 2 = 1,
>(
  params: CreateWorkflowParams<
    TWorkflowId,
    TStateSchema,
    TInputSchema,
    TOutputSchema,
    TSteps,
    TRequestContextSchema,
    TStorageVersion
  >,
) {
  return createEventedWorkflowImpl(params as any) as unknown as Workflow<
    DefaultEngineType,
    TSteps,
    TWorkflowId,
    InferSchemaOutput<TStateSchema>,
    InferPublicSchema<TInputSchema>,
    InferPublicSchema<TOutputSchema>,
    InferPublicSchema<TInputSchema>,
    InferWorkflowRequestContext<TRequestContextSchema>,
    TStorageVersion,
    InferWorkflowInput<TInputSchema>
  >;
}

export function cloneWorkflow<
  TWorkflowId extends string = string,
  TState = unknown,
  TInput = unknown,
  TOutput = unknown,
  TSteps extends Step<string, any, any, any, any, any, DefaultEngineType>[] = Step<
    string,
    any,
    any,
    any,
    any,
    any,
    DefaultEngineType
  >[],
  TPrevSchema = TInput,
  TStorageVersion extends 1 | 2 = any,
  TStartInput = TInput,
>(
  workflow: Workflow<
    DefaultEngineType,
    TSteps,
    string,
    TState,
    TInput,
    TOutput,
    TPrevSchema,
    unknown,
    TStorageVersion,
    TStartInput
  >,
  opts: { id: TWorkflowId },
): Workflow<
  DefaultEngineType,
  TSteps,
  TWorkflowId,
  TState,
  TInput,
  TOutput,
  TPrevSchema,
  unknown,
  TStorageVersion,
  TStartInput
> {
  const wf: Workflow<
    DefaultEngineType,
    TSteps,
    TWorkflowId,
    TState,
    TInput,
    TOutput,
    TPrevSchema,
    unknown,
    TStorageVersion,
    TStartInput
  > = new Workflow({
    id: opts.id,
    inputSchema: workflow.inputSchema,
    outputSchema: workflow.outputSchema,
    steps: workflow.stepDefs,
    mastra: workflow.mastra,
    options: workflow.options,
  });

  wf.steps = { ...workflow.steps };
  wf.setStepFlow([...workflow.stepGraph], [...workflow.serializedStepGraph]);
  wf.commit();
  return wf;
}
