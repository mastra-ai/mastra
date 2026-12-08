import { describe, expect, it } from 'vitest';

import { PUBLISH_AFTER_SAVE_KEY, publishesToReplay } from './suspension-publishes';

const capture = (id: string, executionId: string, toolCallId: string) => ({
  id,
  executionId,
  agentId: 'agent',
  publishes: [{ topic: 'agent.stream.run', event: { type: 'chunk', data: { toolCallId } } }],
});

describe('publishesToReplay', () => {
  it('publishes each capture once, though the engine keeps a suspend payload more than once', () => {
    const first = { [PUBLISH_AFTER_SAVE_KEY]: capture('a', 'exec-1', 'call-1') };
    const result = {
      suspendPayload: { ...first, __workflow_meta: { foreachOutput: [{ suspendPayload: first }] } },
    };

    const { publishes, agentId } = publishesToReplay(result, 'exec-1');

    expect(publishes.map(p => (p.event.data as { toolCallId: string }).toolCallId)).toEqual(['call-1']);
    expect(agentId).toBe('agent');
  });

  it('leaves out the captures of an earlier execution, which were published when it suspended', () => {
    const result = {
      suspendPayload: {
        __workflow_meta: {
          foreachOutput: [
            { suspendPayload: { [PUBLISH_AFTER_SAVE_KEY]: capture('a', 'exec-1', 'call-1') } },
            { suspendPayload: { [PUBLISH_AFTER_SAVE_KEY]: capture('b', 'exec-2', 'call-2') } },
          ],
        },
      },
    };

    const { publishes } = publishesToReplay(result, 'exec-2');

    expect(publishes.map(p => (p.event.data as { toolCallId: string }).toolCallId)).toEqual(['call-2']);
  });
});
