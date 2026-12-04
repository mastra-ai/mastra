import type { ProcessInputStepArgs, Processor } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import type { Tool } from '@mastra/core/tools';
import { createInstructions } from './instructions';
import { DEFAULT_TOOL_ID } from './settings';
import { callableToolNames, createPsychoscriptTool } from './tool';
import type { PsychoscriptCodeModeOptions, PsychoscriptCodeModeResult } from './types';

export type PsychoscriptCodeModeProcessorOptions = PsychoscriptCodeModeOptions;

/**
 * Adds the `execute` tool to every step, over the tools the step resolved (MCP, workspace and
 * request-scoped tools included), and tells the model those tools are also callable in code.
 *
 * Programs are checkpointed to `cache`, else the Mastra server cache. With the default
 * `InMemoryServerCache`, nested approval and nested suspend work within the same process, and
 * periodic and shutdown checkpoints stay in process memory; resuming after a restart or on another
 * instance needs a persistent cache (Redis, Valkey, Convex). `checkpointSecret` is required.
 *
 * @example
 * ```ts
 * const agent = new Agent({
 *   id: 'support',
 *   model,
 *   tools: { getOrder, refund },
 *   inputProcessors: [new PsychoscriptCodeModeProcessor({ checkpointSecret: process.env.CODE_MODE_SECRET! })],
 * });
 * ```
 */
export class PsychoscriptCodeModeProcessor implements Processor<'psychoscript-code-mode'> {
  readonly id = 'psychoscript-code-mode';
  readonly name = 'Psychoscript Code Mode';
  readonly description = 'Adds an execute tool that runs JavaScript programs calling the agent tools';

  private readonly options: PsychoscriptCodeModeOptions;
  private readonly toolId: string;

  constructor(options: PsychoscriptCodeModeProcessorOptions) {
    // Builds a throwaway tool so invalid limits and a missing checkpoint secret fail at construction,
    // not on the first step.
    createPsychoscriptTool({ ...options, tools: {} });
    this.options = options;
    this.toolId = options.id ?? DEFAULT_TOOL_ID;
  }

  /** The step's tools a program may call: callable ones, limited to `activeTools` when it is set. */
  private callableTools(tools: Record<string, unknown> | undefined, activeTools?: string[]) {
    const all = tools ?? {};
    const names = callableToolNames(all, this.toolId).filter(name => !activeTools || activeTools.includes(name));
    return Object.fromEntries(names.map(name => [name, all[name]]));
  }

  private buildTool(tools: Record<string, unknown>): Tool<{ code: string }, PsychoscriptCodeModeResult> | undefined {
    if (Object.keys(tools).length === 0) return undefined;
    return createPsychoscriptTool({ ...this.options, tools });
  }

  async processInputStep(args: ProcessInputStepArgs) {
    const { tools, activeTools, messageList } = args;
    // A caller that restricts the step's tools without listing `execute` must not get it.
    if (activeTools && !activeTools.includes(this.toolId)) return {};
    const tool = this.buildTool(this.callableTools(tools, activeTools));
    if (!tool) return {};
    messageList.addSystem(createInstructions(this.toolId));
    return { tools: { ...tools, [this.toolId]: tool } };
  }

  /**
   * Rebuilds `execute` when the agent prepares tools outside a step, notably a resumed run, which
   * never re-enters `processInputStep`. Not public API: the agent looks this method up by name, as
   * it does for `ToolSearchProcessor`.
   */
  public async getLoadedToolsForRequestContext(args?: {
    requestContext?: RequestContext;
    stepArgs?: ProcessInputStepArgs;
    tools?: Record<string, unknown>;
  }): Promise<Record<string, Tool<any, any>>> {
    const tools = args?.stepArgs?.tools ?? args?.tools;
    const tool = this.buildTool(this.callableTools(tools, args?.stepArgs?.activeTools));
    return tool ? { [this.toolId]: tool } : {};
  }
}
