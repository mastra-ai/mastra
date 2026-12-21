import { createOpenAI } from '@ai-sdk/openai-v5';
import type { LLMock } from '@copilotkit/aimock';
import { stepCountIs } from '@internal/ai-sdk-v5';
import { it, expect, onTestFinished, vi } from 'vitest';
import { Agent } from '../../../../agent';
import { Mastra } from '../../../../mastra';
import { TokenLimiterProcessor } from '../../../../processors/processors/token-limiter';
import { InMemoryStore } from '../../../../storage';
import type { ToolHooks } from '../../../../tools/types';
import { executeCommandTool } from '../../../../workspace/tools/execute-command';
import { runLoopScenario, useLoopScenarioAimock, describeForAllEngines } from '../aimock-scenario';
import { nativeExecutionEngine, SCENARIO_MODEL_ID } from '../types';

/**
 * Regression class: a blocking `beforeToolCall` hook on a workspace sandbox tool (#28753).
 *
 * Mastra Code's PreToolUse hooks block a tool by returning `{ error: reason }` as
 * the substitute output. Sandbox tools run that output through
 * `sandboxToModelOutput`, which used to pass objects through untagged, so the
 * provider built an empty tool result and the model never saw the reason.
 */
describeForAllEngines('AIMock loop scenario: sandbox tool blocked by beforeToolCall hook', engine => {
  const getMock = useLoopScenarioAimock();

  it('sends the block reason to the model as the execute_command tool result', async () => {
    const execute = vi.spyOn(executeCommandTool, 'execute');
    onTestFinished(() => execute.mockRestore());
    const llm = getMock();

    const { requests } = await runLoopScenario({
      engine,
      llm,
      prompt: 'Delete scratch.txt.',
      stopWhen: stepCountIs(3),
      sharedAgent: buildAgent(llm, nativeExecutionEngine(engine), {
        beforeToolCall: () => ({ proceed: false, output: { error: 'Blocked by test hook' } }),
      }),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          {
            toolCalls: [{ id: 'call_rm', name: 'execute_command', arguments: { command: 'rm ./scratch.txt' } }],
          },
        );
        llm.on(
          { endpoint: 'chat', toolCallId: 'call_rm', hasToolResult: true },
          { content: 'The command was blocked.' },
        );
      },
    });

    expect(execute).not.toHaveBeenCalled();
    expect(requests).toHaveLength(2);

    const toolMessage = (
      requests[1]!.body.messages as Array<{ role: string; tool_call_id?: string; content?: unknown }>
    )
      .filter(message => message.role === 'tool' && message.tool_call_id === 'call_rm')
      .at(0);
    expect(toolMessage?.content).toBe('Blocked by test hook');
  });

  // #32867: a hook that blocks with a structured object (not `{ error }`) used to
  // reach the prompt as an untyped tool-result output, and TokenLimiterProcessor
  // aborted the run with "part.output.value is not iterable".
  it('completes the run when a structured block output meets TokenLimiterProcessor', async () => {
    const execute = vi.spyOn(executeCommandTool, 'execute');
    onTestFinished(() => execute.mockRestore());
    const llm = getMock();
    const blockOutput = { blocked: true, message: 'Blocked by application policy' };

    const { requests } = await runLoopScenario({
      engine,
      llm,
      prompt: 'Delete scratch.txt.',
      stopWhen: stepCountIs(3),
      sharedAgent: buildAgent(
        llm,
        nativeExecutionEngine(engine),
        { beforeToolCall: () => ({ proceed: false, output: blockOutput }) },
        [new TokenLimiterProcessor({ limit: 100_000 })],
      ),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          {
            toolCalls: [{ id: 'call_rm', name: 'execute_command', arguments: { command: 'rm ./scratch.txt' } }],
          },
        );
        llm.on(
          { endpoint: 'chat', toolCallId: 'call_rm', hasToolResult: true },
          { content: 'The command was blocked.' },
        );
      },
    });

    expect(execute).not.toHaveBeenCalled();
    expect(requests).toHaveLength(2);

    const toolMessage = (
      requests[1]!.body.messages as Array<{ role: string; tool_call_id?: string; content?: unknown }>
    )
      .filter(message => message.role === 'tool' && message.tool_call_id === 'call_rm')
      .at(0);
    expect(JSON.parse(toolMessage?.content as string)).toEqual(blockOutput);
  });
});

let agentCounter = 0;

function buildAgent(
  llm: LLMock,
  executionEngine: ReturnType<typeof nativeExecutionEngine>,
  hooks: ToolHooks,
  inputProcessors?: TokenLimiterProcessor[],
): { agent: Agent; mastra: Mastra } {
  const openai = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` });
  const id = `sandbox-hook-block-agent-${++agentCounter}`;
  const agent = new Agent({
    id,
    name: id,
    instructions: 'You are a test agent driven by scripted AIMock responses.',
    model: openai(SCENARIO_MODEL_ID),
    tools: { execute_command: executeCommandTool },
    hooks,
    ...(inputProcessors ? { inputProcessors } : {}),
  });
  const mastra = new Mastra({
    agents: { [id]: agent },
    logger: false,
    storage: new InMemoryStore(),
    ...(executionEngine ? { durable: { executionEngine } } : {}),
  });
  return { agent: mastra.getAgent(id), mastra };
}
