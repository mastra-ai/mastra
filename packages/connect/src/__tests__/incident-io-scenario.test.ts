import { describe, expect, it } from 'vitest';

import type { ScenarioContext } from '../../scripts/smoke-test/scenario.js';
import { incidentIoScenario } from '../../scripts/smoke-test/scenarios/incident-io.js';
import { PROVIDERS } from '../index.js';

// Drives the incident.io smoke scenario with a stand-in `call`, so its coverage
// and its limits on real data can be checked without a live workspace.

const provider = PROVIDERS.find(entry => entry.integrationId === 'incident-io')!;
if (provider.transport === 'mcp') throw new Error('incident-io unexpectedly uses MCP');
const tools = provider.createTools({ connectionId: 'connection' });

describe('incident.io smoke scenario', () => {
  it('covers every tool and writes to existing data only through its own action and follow-up', async () => {
    const calls: Array<{ toolId: string; input: unknown }> = [];
    const steps = await incidentIoScenario.run({
      integrationId: 'incident-io',
      tools,
      allTools: tools,
      runId: 'run-1',
      log: { info() {}, warn() {}, error() {} },
      call: async (toolId: string, input: unknown) => {
        calls.push({ toolId, input });
        const listed = toolId.match(/^incident_io_list_(.+)$/)?.[1];
        if (listed) return { [listed]: [{ id: `real-${listed}` }] };
        return { id: 'created', action: { id: 'created' }, follow_up: { id: 'created' } };
      },
    } as unknown as ScenarioContext);

    expect(steps.filter(step => step.status !== 'pass')).toEqual([]);
    expect(new Set(steps.map(step => step.toolId))).toEqual(new Set(Object.keys(tools)));
    expect(calls).toContainEqual({
      toolId: 'incident_io_list_escalations',
      input: { incident_id: 'real-incidents', page_size: 5 },
    });
    const writes = calls.filter(call => !/^incident_io_(list|get)_/.test(call.toolId));
    const onExisting = writes.filter(call => JSON.stringify(call.input).includes('"real-'));
    expect(onExisting.map(call => call.toolId).sort()).toEqual([
      'incident_io_create_action',
      'incident_io_create_follow_up',
    ]);
  });
});
