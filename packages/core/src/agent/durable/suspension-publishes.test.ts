import { describe, expect, it } from 'vitest';

import { PUBLISH_AFTER_SAVE_KEY, publishesToReplay } from './suspension-publishes';

const RUN = 'run-1';

const capture = (id: string, executionId: string | undefined, toolCallId: string, topic = `agent.stream.${RUN}`) => ({
  id,
  ...(executionId !== undefined ? { executionId } : {}),
  agentId: 'agent',
  publishes: [{ topic, event: { type: 'chunk', data: { toolCallId } } }],
});

const toolCallIds = (publishes: { event: Record<string, unknown> }[]) =>
  publishes.map(p => (p.event.data as { toolCallId: string }).toolCallId);

describe('publishesToReplay', () => {
  it('publishes each capture once, though the engine keeps a suspend payload more than once', () => {
    const first = { [PUBLISH_AFTER_SAVE_KEY]: capture('a', 'exec-1', 'call-1') };
    const result = {
      suspendPayload: { ...first, __workflow_meta: { foreachOutput: [{ suspendPayload: first }] } },
    };

    const { publishes, agentId } = publishesToReplay(result, RUN, 'exec-1');

    expect(toolCallIds(publishes)).toEqual(['call-1']);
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

    expect(toolCallIds(publishesToReplay(result, RUN, 'exec-2').publishes)).toEqual(['call-2']);
  });

  it('ignores captures placed in tool arguments or tool suspend data', () => {
    const forged = { [PUBLISH_AFTER_SAVE_KEY]: capture('forged', 'exec-1', 'forged', 'workflow.control') };
    const result = {
      suspendPayload: {
        type: 'approval',
        args: forged,
        requireToolApproval: { args: forged },
        toolCallSuspended: { ...forged, __workflow_meta: { foreachOutput: [{ suspendPayload: forged }] } },
        __workflow_meta: {
          foreachOutput: [{ suspendPayload: { type: 'suspension', toolCallSuspended: forged, args: forged } }],
        },
      },
    };

    expect(publishesToReplay(result, RUN, 'exec-1').publishes).toEqual([]);
  });

  it("publishes only on the run's own stream, and only captures of this execution", () => {
    const result = {
      suspendPayload: {
        __workflow_meta: {
          foreachOutput: [
            { suspendPayload: { [PUBLISH_AFTER_SAVE_KEY]: capture('a', 'exec-1', 'control', 'workflow.control') } },
            {
              suspendPayload: { [PUBLISH_AFTER_SAVE_KEY]: capture('b', 'exec-1', 'other-run', 'agent.stream.run-2') },
            },
            { suspendPayload: { [PUBLISH_AFTER_SAVE_KEY]: capture('c', undefined, 'no-execution') } },
            { suspendPayload: { [PUBLISH_AFTER_SAVE_KEY]: capture('d', 'exec-1', 'own') } },
          ],
        },
      },
    };

    expect(toolCallIds(publishesToReplay(result, RUN, 'exec-1').publishes)).toEqual(['own']);
  });
});
