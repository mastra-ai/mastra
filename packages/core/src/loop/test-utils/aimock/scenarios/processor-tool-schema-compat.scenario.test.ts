import { createOpenAI } from '@ai-sdk/openai-v5';
import type { ChatCompletionRequest } from '@copilotkit/aimock';
import { expect, it } from 'vitest';
import { z } from 'zod/v4';
import { ToolSearchProcessor } from '../../../../processors';
import { createTool } from '../../../../tools';
import { describeForAllEngines, runLoopScenario, useLoopScenarioAimock } from '../aimock-scenario';
import { SCENARIO_MODEL_ID } from '../types';

const inputSchema = z.object({ to: z.string().email(), subject: z.string().optional() });
const recipient = 'reader@example.com';

function makeEmailTool() {
  return createTool({
    id: 'send_email',
    description: 'Send an email.',
    inputSchema,
    execute: async ({ to, subject }) => ({ to, subject: subject ?? 'No subject' }),
  });
}

function emailParameters(body: ChatCompletionRequest) {
  const parameters = body.tools?.find(tool => tool.function.name === 'send_email')?.function.parameters;
  expect(parameters).toMatchObject({ type: 'object', properties: { to: { type: 'string' } } });
  expect(parameters).not.toHaveProperty('properties.to.pattern');
  return parameters;
}

describeForAllEngines('AIMock scenario: provider schema compatibility for processor tools', engine => {
  const getMock = useLoopScenarioAimock();

  // Processor-loaded email schemas must not send a regex that OpenAI Responses rejects (#31024).
  it('sends the same email schema for a ToolSearch-loaded tool and an eager tool', async () => {
    expect(z.toJSONSchema(inputSchema).properties.to).toMatchObject({ format: 'email', pattern: expect.any(String) });
    const llm = getMock();
    const emailCall = {
      toolCalls: [{ id: 'call-email', name: 'send_email', arguments: { to: recipient, subject: null } }],
    };
    const eager = await runLoopScenario({
      engine,
      llm,
      prompt: 'Send an email without a subject.',
      tools: { send_email: makeEmailTool() },
      maxSteps: 3,
      fixtures: mock => {
        mock.on({ endpoint: 'chat', hasToolResult: false }, emailCall);
        mock.on({ endpoint: 'chat', toolCallId: 'call-email', hasToolResult: true }, { content: 'Sent.' });
      },
    });
    const eagerParameters = emailParameters(eager.requests[0]!.body);
    llm.clearFixtures();
    llm.clearRequests();

    const loaded = await runLoopScenario({
      engine,
      llm,
      prompt: 'Load the email tool and send an email without a subject.',
      inputProcessors: [new ToolSearchProcessor({ tools: { send_email: makeEmailTool() } })],
      maxSteps: 4,
      fixtures: mock => {
        mock.on({ endpoint: 'chat', toolCallId: 'call-email', hasToolResult: true }, { content: 'Sent.' });
        mock.on({ endpoint: 'chat', toolCallId: 'call-load', hasToolResult: true }, emailCall);
        mock.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call-load', name: 'load_tool', arguments: { toolName: 'send_email' } }] },
        );
      },
    });
    expect(loaded.requests[0]?.body.tools?.map(tool => tool.function.name)).not.toContain('send_email');
    expect(emailParameters(loaded.requests[1]!.body)).toEqual(eagerParameters);
    const toolResult = (await loaded.output.toolResults).find(result => result.payload.toolName === 'send_email');
    expect(toolResult?.payload.result).toEqual({ to: recipient, subject: 'No subject' });
    expect(await loaded.output.text).toBe('Sent.');
  });

  it('uses the replacement model to convert tools added in the same processor step', async () => {
    const llm = getMock();
    const config = { apiKey: 'aimock-test-key', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` };
    const initialModel = createOpenAI({ ...config, name: 'initial' }).chat('initial-model');
    const replacementModel = createOpenAI(config).chat(SCENARIO_MODEL_ID);
    const tool = makeEmailTool();
    const { output, requests } = await runLoopScenario({
      engine,
      llm,
      prompt: 'Which tool can send an email?',
      model: () => initialModel,
      inputProcessors: [
        {
          id: 'switch-email-model',
          processInputStep: () => ({ model: replacementModel, tools: { send_email: tool } }),
        },
      ],
      maxSteps: 1,
      fixtures: mock => {
        mock.on({ endpoint: 'chat', model: SCENARIO_MODEL_ID }, { content: 'Use the email tool.' });
      },
    });
    expect(requests.map(request => request.body.model)).toEqual([SCENARIO_MODEL_ID]);
    emailParameters(requests[0]!.body);
    expect(await output.text).toBe('Use the email tool.');
  });
});
