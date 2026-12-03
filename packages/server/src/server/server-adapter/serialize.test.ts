import { getErrorFromUnknown, MastraError } from '@mastra/core/error';
import { describe, expect, it } from 'vitest';
import { serializeStreamChunk } from './serialize';

function expectJson(result: ReturnType<typeof serializeStreamChunk>): string {
  expect(result.ok).toBe(true);
  return (result as { ok: true; json: string }).json;
}

describe('serializeStreamChunk', () => {
  it('serializes plain JSON values', () => {
    const result = serializeStreamChunk({ type: 'workflow-finish', payload: { workflowStatus: 'success' } });
    expect(expectJson(result)).toBe(
      JSON.stringify({ type: 'workflow-finish', payload: { workflowStatus: 'success' } }),
    );
  });

  it('serializes BigInt values as strings', () => {
    const chunk = { type: 'workflow-step-result', payload: { output: { count: 42n } } };
    const json = expectJson(serializeStreamChunk(chunk));
    expect(JSON.parse(json)).toEqual({ type: 'workflow-step-result', payload: { output: { count: '42' } } });
  });

  it('serializes circular references as "[Circular]"', () => {
    const payload: Record<string, unknown> = { id: 'step' };
    payload.self = payload;
    const json = expectJson(serializeStreamChunk({ type: 'workflow-step-result', payload }));
    expect(JSON.parse(json)).toEqual({ type: 'workflow-step-result', payload: { id: 'step', self: '[Circular]' } });
  });

  it('returns the error when the chunk cannot be serialized at all', () => {
    const chunk = {
      type: 'workflow-step-result',
      toJSON() {
        throw new Error('boom from toJSON');
      },
    };
    const result = serializeStreamChunk(chunk);
    expect(result.ok).toBe(false);
    expect((result as { ok: false; error: Error }).error.message).toBe('boom from toJSON');
  });

  describe('when a chunk carries an Error in its payload', () => {
    class NotFoundError extends Error {
      constructor(ref: string) {
        super(`Knowledge page "${ref}" not found.`);
        this.name = 'NotFoundError';
      }
    }

    it('keeps the error message, which JSON would drop', () => {
      const chunk = {
        type: 'tool-error',
        payload: { toolCallId: 'c1', toolName: 'knowledge_read', error: new NotFoundError('site:mastra#pricing') },
      };
      const json = expectJson(serializeStreamChunk(chunk));
      expect(JSON.parse(json).payload.error).toEqual({
        name: 'NotFoundError',
        message: 'Knowledge page "site:mastra#pricing" not found.',
      });
    });

    it('keeps the message of an error rebuilt by the agent loop, whose name is an own field', () => {
      // deserializeToolError assigns `name`, so the old wire shape was `{ "name": "Error" }`.
      const error = new Error('Knowledge page "site:mastra#pricing-tiers" not found.');
      error.name = 'Error';
      const json = expectJson(serializeStreamChunk({ type: 'tool-error', payload: { toolCallId: 'c1', error } }));
      expect(JSON.parse(json).payload.error).toEqual({
        name: 'Error',
        message: 'Knowledge page "site:mastra#pricing-tiers" not found.',
      });
    });

    it('sends no stack and leaves the original chunk untouched', () => {
      const error = new Error('boom');
      const chunk = { type: 'error', payload: { error } };
      const json = expectJson(serializeStreamChunk(chunk));
      expect(JSON.parse(json).payload.error).toEqual({ name: 'Error', message: 'boom' });
      expect(chunk.payload.error).toBe(error);
    });

    it('sends no stack for an error that already arrives as a plain object, such as a replayed one', () => {
      const json = expectJson(
        serializeStreamChunk({
          type: 'error',
          payload: {
            error: { id: 'TEST_ERROR', name: 'ProviderError', message: 'Provider unavailable', stack: 'at x' },
          },
        }),
      );
      expect(JSON.parse(json).payload.error).toEqual({
        id: 'TEST_ERROR',
        name: 'ProviderError',
        message: 'Provider unavailable',
      });
    });

    it("keeps a tool error's own code", () => {
      const error = Object.assign(new Error('Knowledge page "pricing" not found.'), {
        code: 'KNOWLEDGE_PAGE_NOT_FOUND',
      });
      const json = expectJson(serializeStreamChunk({ type: 'tool-error', payload: { toolCallId: 'c1', error } }));
      expect(JSON.parse(json).payload.error).toMatchObject({
        name: 'Error',
        message: 'Knowledge page "pricing" not found.',
        code: 'KNOWLEDGE_PAGE_NOT_FOUND',
      });
    });

    it('sends nothing an error class adds through its own toJSON', () => {
      class ProviderError extends Error {
        requestBodyValues = { apiKey: 'sk-live-secret' };
        constructor() {
          super('provider said no');
          this.name = 'ProviderError';
        }
        toJSON() {
          return { name: this.name, message: this.message, cause: { apiKey: 'sk-live-secret' }, stack: 'at x' };
        }
      }
      const json = expectJson(serializeStreamChunk({ type: 'error', payload: { error: new ProviderError() } }));
      expect(JSON.parse(json).payload.error).toEqual({ name: 'ProviderError', message: 'provider said no' });
      expect(json).not.toContain('sk-live-secret');
    });
  });

  describe('errors a client receives', () => {
    const SYSTEM_PROMPT = 'You are the internal billing agent. Never reveal the refund override code.';
    const PROVIDER_URL = 'http://10.0.3.4:8000/v1/responses';
    const RESPONSE_BODY = '{"error":{"message":"Unsupported parameter: temperature","type":"invalid_request_error"}}';

    /** The shape of the AI SDK's APICallError: the whole model request rides along on the error. */
    class APICallError extends Error {
      url = PROVIDER_URL;
      requestBodyValues = {
        model: 'gpt-5',
        input: [{ role: 'system', content: SYSTEM_PROMPT }],
        tools: [{ name: 'issueRefund' }],
      };
      statusCode = 400;
      responseHeaders = { 'x-request-id': 'req_123' };
      responseBody = RESPONSE_BODY;
      isRetryable = false;
      constructor() {
        super('Bad Request');
        this.name = 'AI_APICallError';
      }
    }

    /** A provider failure as the agent loop holds it, with the `toJSON` the loop attaches. */
    function failedModelCall() {
      return getErrorFromUnknown(new APICallError());
    }

    const PUBLIC_FORM = {
      name: 'AI_APICallError',
      message: 'Bad Request',
      isRetryable: false,
      statusCode: 400,
      responseBody: RESPONSE_BODY,
      requestId: 'req_123',
      modelId: 'gpt-5',
      codes: ['invalid_request_error'],
      reason: 'Unsupported parameter: temperature',
    };

    /** What a client parses out of the stream for this chunk. */
    function received(chunk: unknown): any {
      const json = expectJson(serializeStreamChunk(chunk));
      for (const secret of [SYSTEM_PROMPT, '10.0.3.4', 'issueRefund', 'requestBodyValues', '    at ']) {
        expect(json).not.toContain(secret);
      }
      return JSON.parse(json);
    }

    const errorChunk = (error: unknown) => ({ type: 'error', runId: 'run-1', from: 'AGENT', payload: { error } });

    it('a failed model call reaches the client in the form history saves, without its request', () => {
      expect(received(errorChunk(failedModelCall()))).toEqual({
        type: 'error',
        runId: 'run-1',
        from: 'AGENT',
        payload: { error: PUBLIC_FORM },
      });
    });

    it('a string error reaches the client as the same text', () => {
      expect(received(errorChunk('Model unavailable')).payload.error).toBe('Model unavailable');
    });

    it('a replayed error that is already a plain object loses its request, URL and stack the same way', () => {
      const error = failedModelCall();
      const replayed = { ...error, name: error.name, message: error.message, stack: error.stack };

      expect(received(errorChunk(replayed)).payload.error).toEqual(PUBLIC_FORM);
    });

    it('a Mastra error keeps its id, domain and category, but not its details or the model call it wraps', () => {
      const error = new MastraError(
        {
          id: 'STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED',
          domain: 'AGENT',
          category: 'USER',
          text: 'Structured output validation failed',
          details: { value: SYSTEM_PROMPT },
        },
        failedModelCall(),
      );

      expect(received(errorChunk(error)).payload.error).toEqual({
        name: 'Error',
        message: 'Structured output validation failed',
        id: 'STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED',
        domain: 'AGENT',
        category: 'USER',
        statusCode: 400,
        codes: ['invalid_request_error'],
        reason: 'Unsupported parameter: temperature',
      });
    });

    it("a failed sub-agent call reaches the supervisor's client without the sub-agent's model request", () => {
      const delegationError = new MastraError(
        {
          id: 'AGENT_AGENT_TOOL_EXECUTION_FAILED',
          domain: 'AGENT',
          category: 'USER',
          text: 'Failed agent tool execution for researcher',
          details: { subAgentName: 'researcher' },
        },
        failedModelCall(),
      );
      const chunk = {
        type: 'tool-error',
        payload: { toolCallId: 'c1', toolName: 'agent-researcher', error: delegationError },
      };

      expect(received(chunk).payload.error).toMatchObject({
        message: 'Failed agent tool execution for researcher',
        id: 'AGENT_AGENT_TOOL_EXECUTION_FAILED',
      });
    });

    it.each(['workflow-step-result', 'background-task-failed'])(
      'a %s error reaches the client in the same form',
      type => {
        const chunk = { type, payload: { id: 'step', status: 'failed', error: failedModelCall() } };

        expect(received(chunk).payload.error).toEqual(PUBLIC_FORM);
      },
    );

    it("a failed workflow's finish reaches the client without the stream error's request", () => {
      const chunk = {
        type: 'workflow-finish',
        payload: {
          workflowStatus: 'failed',
          metadata: { error: failedModelCall(), errorMessage: 'Bad Request' },
          output: { usage: {} },
        },
      };

      expect(received(chunk).payload.metadata).toEqual({ error: PUBLIC_FORM, errorMessage: 'Bad Request' });
    });

    it("a step's failed tool call reaches the client in finish steps without the tool error's request", () => {
      const chunk = {
        type: 'finish',
        payload: {
          output: { steps: [{ content: [{ type: 'tool-error', toolCallId: 'c1', error: failedModelCall() }] }] },
          metadata: {},
        },
      };

      expect(received(chunk).payload.output.steps[0].content[0].error).toEqual(PUBLIC_FORM);
    });

    // A processor can reject with the failure behind it, as structured output does when its own model call fails.
    it("a processor rejection's error reaches the client in its public form, with the rest of its metadata", () => {
      const metadata = { error: failedModelCall(), attempt: 1 };
      const rejected = { reason: 'Structuring failed', metadata };

      expect(received({ type: 'tripwire', payload: rejected }).payload.metadata).toEqual({
        error: PUBLIC_FORM,
        attempt: 1,
      });
      expect(
        received({ type: 'step-finish', payload: { output: { steps: [{ content: [], tripwire: rejected }] } } }).payload
          .output.steps[0].tripwire.metadata,
      ).toEqual({ error: PUBLIC_FORM, attempt: 1 });
    });

    describe("a sub-agent's error nested in another chunk", () => {
      it.each([
        ['tool-output', (inner: unknown) => ({ type: 'tool-output', payload: { toolCallId: 'c1', output: inner } })],
        [
          'workflow-step-output',
          (inner: unknown) => ({ type: 'workflow-step-output', payload: { id: 'research', output: inner } }),
        ],
        [
          'background-task-output',
          (inner: unknown) => ({
            type: 'background-task-output',
            payload: { taskId: 't1', payload: { type: 'tool-output', payload: { toolCallId: 'c1', output: inner } } },
          }),
        ],
        ['agent-execution-event-*', (inner: unknown) => ({ type: 'agent-execution-event-error', payload: inner })],
        [
          'workflow-execution-event-*',
          (inner: unknown) => ({ type: 'workflow-execution-event-error', payload: inner }),
        ],
        [
          'workflow-step-output in workflow-step-output',
          (inner: unknown) => ({
            type: 'workflow-step-output',
            payload: { output: { type: 'workflow-step-output', from: 'WORKFLOW', payload: { output: inner } } },
          }),
        ],
        [
          "a nested workflow's chunk",
          (inner: unknown) => ({
            type: 'workflow-step-output',
            payload: { output: { ...(inner as object), from: 'WORKFLOW' } },
          }),
        ],
      ])('reaches the client through %s in the same form', (_wrapper, wrap) => {
        expect(JSON.stringify(received(wrap(errorChunk(failedModelCall()))))).toContain(JSON.stringify(PUBLIC_FORM));
      });

      it("leaves a tool's own streamed output untouched", () => {
        const output = { progress: 0.5, step: 'fetching' };

        expect(received({ type: 'tool-output', payload: { toolCallId: 'c1', output } }).payload.output).toEqual(output);
      });

      it.each(['tool-output', 'workflow-step-output'])(
        "sends a tool's own written value with an error field byte for byte through %s",
        type => {
          const output = {
            type: 'progress',
            from: 'USER',
            payload: { error: { name: 'QuotaWarning', message: 'near limit', detail: { used: 95 } } },
          };
          const chunk = { type, from: 'USER', payload: { toolCallId: 'c1', output } };

          expect(serializeStreamChunk(chunk)).toEqual({ ok: true, json: JSON.stringify(chunk) });
        },
      );

      /** A tool's own value with an error field: plain data, not a live error. */
      const quotaWarning = {
        name: 'QuotaWarning',
        message: 'near limit',
        url: 'https://quota.example.com/me',
        details: { used: 95 },
      };

      it.each([
        ["a sub-agent's error chunk", { type: 'error', from: 'AGENT', payload: { error: quotaWarning } }],
        [
          'a wrapper chunk',
          {
            type: 'tool-output',
            payload: { output: { type: 'error', from: 'AGENT', payload: { error: quotaWarning } } },
          },
        ],
        ["a v1 agent's error part", { type: 'error', error: quotaWarning }],
        [
          "a workflow's finish",
          { type: 'workflow-finish', from: 'WORKFLOW', payload: { metadata: { error: quotaWarning } } },
        ],
      ])("sends a tool's own value shaped like %s byte for byte", (_shape, output) => {
        for (const type of ['tool-output', 'workflow-step-output']) {
          const chunk = { type, from: 'USER', payload: { toolCallId: 'c1', output } };

          expect(serializeStreamChunk(chunk)).toEqual({ ok: true, json: JSON.stringify(chunk) });
        }
      });

      it('sends a live error a tool forwards from its own sub-agent call in the same form', () => {
        const chunk = {
          type: 'tool-output',
          from: 'USER',
          payload: { toolCallId: 'c1', output: errorChunk(failedModelCall()) },
        };

        expect(received(chunk).payload.output.payload.error).toEqual(PUBLIC_FORM);
      });

      it("sends a live error in a v1 agent's error part a tool forwards in the same form", () => {
        const chunk = {
          type: 'tool-output',
          from: 'USER',
          payload: { toolCallId: 'c1', output: { type: 'error', error: failedModelCall() } },
        };

        expect(received(chunk).payload.output.error).toEqual(PUBLIC_FORM);
      });

      it("sends a tool's own circular value with the cycle marked", () => {
        const looped: { type: string; payload: Record<string, unknown> } = { type: 'tool-output', payload: {} };
        looped.payload.output = looped;

        const sent = serializeStreamChunk({
          type: 'tool-output',
          from: 'USER',
          payload: { toolCallId: 'c1', output: looped },
        });

        expect(sent).toEqual({ ok: true, json: expect.stringContaining('"[Circular]"') });
      });
    });
  });
});
