import { registerApiRoute } from '@mastra/core/server';

// Plays the model provider for gateway-failure-agent: an OpenAI-style refusal.
export const e2eGatewayRoute = registerApiRoute('/e2e-gateway/chat/completions', {
  method: 'POST',
  handler: async c =>
    c.json(
      { error: { message: 'e2e gateway refused the request', type: 'invalid_request_error', code: 'e2e_refused' } },
      400,
    ),
});
