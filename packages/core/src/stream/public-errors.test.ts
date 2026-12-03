import { describe, expect, it } from 'vitest';

import { toPublicForwardedChunk } from './public-errors';

/** A failed tool call as a step summary records it, with a provider error's private fields. */
const failedStep = {
  content: [
    {
      type: 'tool-error',
      toolCallId: 'call-1',
      error: { name: 'AI_APICallError', message: 'Service Unavailable', url: 'http://10.0.3.4/v1', statusCode: 503 },
    },
  ],
};

describe('a forwarded chunk', () => {
  it("rewrites the failed tool calls in a finish chunk's step summary", () => {
    const chunk = { type: 'finish', payload: { output: { usage: {}, steps: [failedStep] } } };

    expect(toPublicForwardedChunk(chunk).payload.output.steps[0].content[0].error).toEqual({
      name: 'AI_APICallError',
      message: 'Service Unavailable',
      statusCode: 503,
    });
  });

  it("keeps a tool's own value shaped like a step summary as written", () => {
    const report = { steps: [{ content: [{ type: 'tool-error', error: { remaining: 0 } }] }] };
    const chunk = { type: 'tool-output', payload: { toolCallId: 'call-2', output: report } };

    expect(toPublicForwardedChunk(chunk)).toBe(chunk);
  });
});
