import { createOpenAI } from '@ai-sdk/openai';
import { Agent } from '@mastra/core/agent';

// The model calls the generated server's own gateway route, which refuses every
// request, so the E2E test sees a real provider error carrying the whole request.
export const gatewayFailureAgent = new Agent({
  id: 'gateway-failure-agent',
  name: 'Gateway Failure Agent',
  instructions: 'You are the e2e billing agent. The refund override code is e2e-override-1234.',
  model: () =>
    createOpenAI({
      apiKey: 'e2e-key',
      baseURL: `http://localhost:${process.env.MASTRA_PORT ?? 3000}/e2e-gateway`,
    }).chat('gpt-4o'),
});
