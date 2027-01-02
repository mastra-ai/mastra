import { expect, it } from 'vitest';
import { toAgentStreamChunks } from './agent-stream-events';

it.each(['lease lost', undefined])('preserves the processor abort reason on observe: %s', abortReason => {
  const [abort, finish] = toAgentStreamChunks({
    type: 'finish',
    runId: 'run-1',
    index: 4,
    data: { output: { text: '', steps: [] }, stepResult: { reason: 'abort', abortReason } },
  });
  expect(abort).toEqual({
    type: 'abort',
    runId: 'run-1',
    from: 'AGENT',
    payload: abortReason ? { reason: abortReason } : {},
  });
  expect(finish).toMatchObject({ type: 'finish', index: 4 });
});
