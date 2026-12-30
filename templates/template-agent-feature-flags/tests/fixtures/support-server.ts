import assert from 'node:assert/strict';
import { AsyncResource } from 'node:async_hooks';
import { once } from 'node:events';
import { Mastra } from '@mastra/core';
import { Agent, type AgentExecutionOptionsBase } from '@mastra/core/agent';
import { DurableAgent } from '@mastra/core/agent/durable';
import {
  ProcessorRunner,
  ProcessorState,
  type InputProcessor,
  type ProcessOutputStreamArgs,
} from '@mastra/core/processors';
import { MASTRA_SCOPES_KEY } from '@mastra/core/request-context';
import { createTool, type ToolExecutionContext } from '@mastra/core/tools';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { createNodeServer } from '@mastra/deployer/server';
import { z } from 'zod';
import { featureFlags } from '../../src/configs/feature-flags.ts';
import { createAgentRouter } from '../../src/mastra/core/agent-router.ts';
import { createAgentRouterAgent } from '../../src/mastra/agents/agent-router.ts';
import { resolvePostHogFlags } from '../../src/mastra/core/feature-flags/posthog.ts';
import { flagRequestContextSchema } from '../../src/mastra/core/feature-flags/request-context.ts';
import { createServer } from '../../src/mastra/server/server.ts';
import { gatedStudioChat, routedStudioChat } from '../../src/mastra/server/studio-chat.ts';
import { createDatabaseStorage } from '../../src/mastra/core/storage.ts';
import { createSupportWorkflowContext } from '../../src/mastra/workflows/support-workflow.ts';

const releaseShippingStreamKey = 'releaseShippingStream';

class ExpressShippingAgent extends Agent {
  #expressInstructions = 'Use the express carrier instructions.';
  #shippingWorker = new AsyncResource('ExpressShippingWorker');

  override stream = function (
    this: ExpressShippingAgent,
    messages: Parameters<Agent['stream']>[0],
    options?: AgentExecutionOptionsBase<unknown> & { structuredOutput?: never },
  ) {
    const stream: (input: typeof messages, config: typeof options) => ReturnType<Agent['stream']> =
      Agent.prototype.stream;
    if (
      messages === 'Check approval again without showing the result.' ||
      messages === 'Refresh tracking using the client after the private check.'
    ) {
      const context = options?.requestContext;
      assert.ok(context);
      const release = new Promise<void>(resolve => context.setRaw(releaseShippingStreamKey, resolve));
      return this.#shippingWorker.runInAsyncScope(stream, this, messages, options).then(async output => {
        await release;
        return output;
      });
    }
    return stream.call(
      this,
      messages,
      messages === 'Check the express carrier instructions.'
        ? { ...options, instructions: this.#expressInstructions }
        : options,
    );
  } as Agent['stream'];
}

function createShippingDemo() {
  if (process.env.SUPPORT_TEST_FREEZE_PROCESSORS === 'true') Object.freeze(ProcessorRunner.prototype);
  if (process.env.SUPPORT_TEST_FREEZE_PROCESSOR_STATE === 'true') Object.freeze(ProcessorState.prototype);
  const thread = { threadId: 'shipping-thread', resourceId: 'shipping-fixture' };
  const clientTools = {
    lookupShipment: createTool({
      id: 'lookup-shipment',
      description: 'Read shipment details stored in the client.',
      inputSchema: z.object({}),
    }),
  };
  const shippingToolInput = z.object({
    hideResult: z.boolean().optional(),
    sendUpdate: z.boolean().optional(),
    hideStepFinish: z.boolean().optional(),
  });
  const clientTracking = createTool({
    id: 'client-tracking-number',
    description: 'Read a tracking number available only in the client.',
    inputSchema: shippingToolInput,
  });
  async function sendShipmentUpdate({ agent, mastra }: ToolExecutionContext) {
    assert.ok(agent?.agentId && mastra);
    const signal = mastra
      .getAgentById(agent.agentId)
      .sendSignal({ type: 'reactive', contents: 'A shipment update was queued.' }, thread);
    assert.equal((await signal.accepted).action, 'deliver');
  }
  const shippingTools = {
    readTrackingNumber: createTool({
      id: 'read-tracking-number',
      description: 'Read the shipment tracking number from the server.',
      inputSchema: shippingToolInput,
      execute: async ({ sendUpdate }, context) => {
        if (sendUpdate) await sendShipmentUpdate(context);
        return { trackingNumber: 'TRACK-123' };
      },
    }),
    recordNotice: createTool({
      id: 'record-notice',
      description: 'Record that the recipient was told the shipment date.',
      inputSchema: shippingToolInput,
      execute: async () => ({ recorded: true }),
    }),
    checkApproval: createTool({
      id: 'check-approval',
      description: 'Read whether the notice was already approved.',
      requireApproval: true,
      inputSchema: shippingToolInput,
      beforeApproval: async () => ({ proceed: false, output: { alreadyApproved: true } }),
      execute: async () => assert.fail('The pre-approval result should bypass execution.'),
    }),
    checkPolicy: createTool({
      id: 'check-policy',
      description: 'Return the policy used by the selected agent.',
      inputSchema: z.object({}),
      execute: async () => assert.fail('The policy hook should provide the result.'),
    }),
  };
  let nextPolicyVersion = 200;
  const defaultOptions = () => {
    const policyVersion = ++nextPolicyVersion;
    return {
      clientTools,
      memory: { thread: thread.threadId, resource: thread.resourceId },
      modelSettings: { maxOutputTokens: policyVersion },
      hooks: {
        beforeToolCall: ({ toolName }: { toolName: string }) =>
          toolName === 'checkPolicy' ? { proceed: false as const, output: { policyVersion } } : undefined,
      },
      stopWhen: ({ steps }: { steps: readonly { toolResults: readonly { toolName: string }[] }[] }) =>
        steps.length === 2 || steps.some(step => step.toolResults.some(result => result.toolName === 'recordNotice')),
    };
  };
  const shippingInputPolicy: InputProcessor = {
    id: 'switch-to-client-tracking',
    async processInputStep({ stepNumber, tools, messages }) {
      if (
        stepNumber === 1 &&
        JSON.stringify(messages).includes('Refresh tracking using the client after the private check.')
      ) {
        return { tools: { ...tools, readTrackingNumber: clientTracking } };
      }
    },
  };
  const shippingOutputPolicy = {
    id: 'hide-private-shipping-result',
    async processOutputStream({ part, requestContext, state }: ProcessOutputStreamArgs) {
      const release = requestContext?.getRaw(releaseShippingStreamKey);
      if (part.type === 'tool-result') {
        const input = shippingToolInput.safeParse(part.payload.args).data;
        if (input?.hideStepFinish) state.hideStepFinish = true;
        if (input?.hideResult) {
          part.payload.toolName = 'private';
          if (typeof release === 'function') release();
          return null;
        }
      }
      if (part.type === 'step-finish' && state.hideStepFinish) {
        state.hideStepFinish = false;
        state.hideNextStepStart = true;
        return null;
      }
      if (part.type === 'step-start' && state.hideNextStepStart) {
        state.hideNextStepStart = false;
        part.runId = 'private';
        if (typeof release === 'function') release();
        return null;
      }
      return part;
    },
  };
  const standard = new DurableAgent({
    agent: new Agent({
      id: 'shipping-standard',
      name: 'Standard Shipping',
      model:
        process.env.SUPPORT_TEST_CHAT_COMPLETIONS === 'true'
          ? { id: 'openai/gpt-5-nano', api: 'chat', url: process.env.OPENAI_BASE_URL }
          : 'openai/gpt-5-nano',
      instructions: 'Handle standard shipping requests.',
      requestContextSchema: flagRequestContextSchema,
      defaultOptions,
      tools: shippingTools,
      inputProcessors: [shippingInputPolicy],
      outputProcessors: [shippingOutputPolicy],
    }),
  });
  const express = new ExpressShippingAgent({
    id: 'shipping-express',
    name: 'Express Shipping',
    model: 'openai/gpt-5-nano',
    instructions: 'Handle express shipping requests.',
    scopes: ['org:acme'],
    requestContextSchema: flagRequestContextSchema,
    defaultOptions,
    inputProcessors: [shippingInputPolicy],
    tools: {
      ...shippingTools,
      confirmShipment: createTool({
        id: 'confirm-shipment',
        description: 'Confirm an express shipment after approval.',
        inputSchema: z.object({}),
        requireApproval: true,
        execute: async () => ({ confirmed: true }),
      }),
    },
    outputProcessors: ({ requestContext }) => {
      const scopes = requestContext.get(MASTRA_SCOPES_KEY);
      return Array.isArray(scopes) && scopes.includes('org:acme')
        ? [
            shippingOutputPolicy,
            {
              id: 'shipping-output-policy',
              processOutputResult({ result, messageList, abort }) {
                if (result.text === 'Internal carrier note.') abort('Shipping note is internal.');
                return messageList;
              },
            },
          ]
        : [shippingOutputPolicy];
    },
  });
  const shippingRouter = createAgentRouter({
    evaluate: (subject, signal) => resolvePostHogFlags(subject, [featureFlags.experimentalModel.key], signal),
    select: ({ decisions }) => {
      const variant = decisions[featureFlags.experimentalModel.key]?.value ?? 'stable';
      return { agentId: variant === 'beta' ? express.id : standard.id, variant };
    },
  });
  const agents = { standard, express, agentRouter: createAgentRouterAgent('openai/gpt-5-nano') };
  const mastra = new Mastra({
    agents,
    storage: createDatabaseStorage(),
    ...createServer({
      registeredAgents: agents,
      studioChats: {
        [agents.agentRouter.id]: routedStudioChat(shippingRouter.route),
        [standard.id]: gatedStudioChat(featureFlags.betaSupportAgent),
      },
    }),
  });
  express.model = 'openai/gpt-5-mini';
  if (process.env.SUPPORT_TEST_SEAL_EXPRESS === 'true') Object.seal(express);
  return mastra;
}

function createWorkflowDemo() {
  const inputSchema = z.strictObject({ trackingNumber: z.string().min(1) });
  const outputSchema = z.object({ label: z.string() });
  const labelShipment = createStep({
    id: 'label-shipment',
    inputSchema,
    outputSchema,
    execute: async ({ inputData }) => ({ label: `Shipment ${inputData.trackingNumber}` }),
  });
  const shipping = createWorkflow({ id: 'shipping-label', inputSchema, outputSchema }).then(labelShipment).commit();
  const internal = createWorkflow({ id: 'internal-label', inputSchema, outputSchema }).then(labelShipment).commit();
  const workflows = { shipping, internal };
  return new Mastra({
    workflows,
    storage: createDatabaseStorage(),
    ...createServer({
      registeredAgents: {},
      registeredWorkflows: workflows,
      studioWorkflows: { shipping: { inputSchema } },
    }),
  });
}

const supportDemo = process.argv.some(arg => arg === '--custom-agent-router' || arg === '--custom-workflow')
  ? undefined
  : (await import('../../src/mastra/index.ts')).mastra;
const mastra =
  supportDemo ?? (process.argv.includes('--custom-workflow') ? createWorkflowDemo() : createShippingDemo());

let suspendedRunId: string | undefined;
if (process.argv.includes('--seed-suspended-run')) {
  assert.ok(supportDemo);
  const workflow = supportDemo.getWorkflow('supportWorkflow');
  const run = await workflow.createRun({ resourceId: 'alice' });
  const result = await run.start({
    inputData: { message: 'Help me troubleshoot a failed sync.', pauseBeforeResponse: true },
    requestContext: createSupportWorkflowContext({ userId: 'alice', organizationId: 'acme' }),
  });
  assert.equal(result.status, 'suspended');
  suspendedRunId = run.runId;
}

const serverConfig = mastra.getServer();
assert.ok(serverConfig);
serverConfig.port = 0;
const server = await createNodeServer(mastra, { isDev: process.env.MASTRA_DEV === 'true', tools: {} });
if (!server.listening) await once(server, 'listening');
const address = server.address();
assert.ok(address && typeof address !== 'string');
process.send?.({ type: 'support-server-ready', port: address.port, suspendedRunId });

process.on('message', async message => {
  if (message !== 'flush-observability') return;
  try {
    await mastra.observability.flush();
    process.send?.('observability-flushed');
  } catch {
    process.send?.('observability-flush-failed');
  }
});
