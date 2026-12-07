import { getErrorFromUnknown } from '@mastra/core/error';
import { describe, expect, it } from 'vitest';
import { buildStreamErrorMessage } from '../stream-error-message';

const MESSAGE = "You don't have inference credits left. Add credits at https://projects.mastra.ai/";

/** The error chunk's payload as a Mastra server streams it when the gateway answers 402. */
function gatewayRefusal(url: string) {
  return {
    message: MESSAGE,
    name: 'AI_APICallError',
    url,
    statusCode: 402,
    responseBody: JSON.stringify({ error: { message: MESSAGE, type: 'billing_error' } }),
    isRetryable: false,
    data: { error: { code: null, message: MESSAGE, type: 'billing_error' } },
  };
}

describe('buildStreamErrorMessage', () => {
  it('marks a run the Mastra Gateway refused for lack of credits', () => {
    const message = buildStreamErrorMessage({
      runId: 'run',
      payload: { error: gatewayRefusal('https://gateway-api.mastra.ai/v1/chat/completions') },
    });
    expect(message.content.metadata).toEqual({ status: 'error', errorKind: 'gateway_credits' });
    expect(message.content.parts).toEqual([{ type: 'text', text: MESSAGE }]);
  });

  it('marks the same refusal when the client threw it as an Error', () => {
    const error = getErrorFromUnknown(gatewayRefusal('https://gateway-api.mastra.ai/v1/chat/completions'), {
      supportSerialization: false,
    });
    const message = buildStreamErrorMessage({ runId: 'thrown', payload: { error } });
    expect(message.content.metadata).toEqual({ status: 'error', errorKind: 'gateway_credits' });
  });

  it("leaves another provider's quota error as a plain error", () => {
    const message = buildStreamErrorMessage({
      runId: 'run',
      payload: {
        error: { ...gatewayRefusal('https://api.openai.com/v1/chat/completions'), message: 'quota exceeded' },
      },
    });
    expect(message.content.metadata).toEqual({ status: 'error' });
  });

  it('leaves a non-quota gateway error as a plain error', () => {
    const message = buildStreamErrorMessage({
      runId: 'run',
      payload: {
        error: {
          ...gatewayRefusal('https://gateway-api.mastra.ai/v1/chat/completions'),
          statusCode: 500,
          message: 'Upstream failed',
          responseBody: '',
          data: undefined,
        },
      },
    });
    expect(message.content.metadata).toEqual({ status: 'error' });
  });
});
