import { createOpenAI } from '@ai-sdk/openai-v5';
import type { ChatCompletionRequest } from '@copilotkit/aimock';
import { expect, it } from 'vitest';
import { z } from 'zod/v4';
import { ToolSearchProcessor } from '../../../../processors';
import { createTool } from '../../../../tools';
import { describeForAllEngines, runLoopScenario, useLoopScenarioAimock } from '../aimock-scenario';
import { SCENARIO_MODEL_ID } from '../types';

// `ref` uses a JavaScript-only named group, which OpenAI rejects in every mode, so its pattern is the one keyword the
// layer removes from this non-strict request. The email `format` and `pattern` are accepted and sent as written.
const inputSchema = z.object({
  to: z.string().email(),
  subject: z.string().optional(),
  ref: z
    .string()
    .regex(/^(?<id>\d+)$/)
    .optional(),
});
const emailPattern = (z.toJSONSchema(inputSchema).properties.to as { pattern: string }).pattern;
const recipient = 'reader@example.com';

function makeEmailTool() {
  return createTool({
    id: 'send_email',
    description: 'Send an email.',
    inputSchema,
    execute: async ({ to, subject }) => ({ to, subject: subject ?? 'No subject' }),
  });
}

function emailTool(body: ChatCompletionRequest, name = 'send_email') {
  return body.tools?.find(tool => tool.function.name === name)?.function;
}

function emailParameters(body: ChatCompletionRequest) {
  const parameters = emailTool(body)?.parameters;
  expect(parameters).toMatchObject({
    type: 'object',
    properties: { to: { type: 'string', format: 'email', pattern: emailPattern }, ref: { type: 'string' } },
    required: ['to'],
  });
  expect(parameters).not.toHaveProperty('properties.ref.pattern');
  return parameters;
}

describeForAllEngines('AIMock scenario: provider schema compatibility for processor tools', engine => {
  const getMock = useLoopScenarioAimock();

  // Processor-loaded tools get the same OpenAI schema rules as eager tools (#31024).
  it('sends the same email schema for a ToolSearch-loaded tool and an eager tool', async () => {
    expect(emailPattern).toEqual(expect.any(String));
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
    expect(emailTool(eager.requests[0]!.body)?.strict).not.toBe(true);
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

  // Strict mode refuses regex lookarounds (OpenAI: "regex lookaround is not supported"), so a strict tool sends `code`
  // without its pattern, lists every field as required and lets optional ones be null. The email pattern has no
  // lookaround and is sent in both modes. The JavaScript-only `ref` pattern is removed in every mode.
  it('removes only what strict mode refuses from a strict tool', async () => {
    const llm = getMock();
    const strictTool = createTool({
      id: 'send_email_strict',
      description: 'Send an email.',
      inputSchema: inputSchema.extend({ code: z.string().regex(/^(?!0)\d+$/) }),
      strict: true,
      execute: async ({ to }) => ({ to }),
    });
    const { requests } = await runLoopScenario({
      engine,
      llm,
      prompt: 'Which tools can send an email?',
      tools: { send_email: makeEmailTool(), send_email_strict: strictTool },
      maxSteps: 1,
      fixtures: mock => {
        mock.on({ endpoint: 'chat' }, { content: 'Both.' });
      },
    });
    const body = requests[0]!.body;
    // AI SDK v5 sends one strict flag for the whole request, so the other tool is prepared for strict mode too.
    expect(emailTool(body)?.parameters).toMatchObject({
      required: ['to', 'subject', 'ref'],
      additionalProperties: false,
    });
    expect(emailTool(body)?.parameters).not.toHaveProperty('properties.ref.pattern');
    const strict = emailTool(body, 'send_email_strict');
    expect(strict?.parameters).toMatchObject({
      type: 'object',
      properties: {
        to: { type: 'string', format: 'email', pattern: emailPattern },
        subject: { type: ['string', 'null'] },
        ref: { type: ['string', 'null'] },
        code: { type: 'string' },
      },
      required: ['to', 'subject', 'ref', 'code'],
      additionalProperties: false,
    });
    expect(strict?.parameters).not.toHaveProperty('properties.code.pattern');
    expect(strict?.parameters).not.toHaveProperty('properties.ref.pattern');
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
