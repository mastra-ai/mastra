import { describe, expect, it } from 'vitest';

import type { ScenarioContext } from '../../scripts/smoke-test/scenario.js';
import { incidentIoScenario } from '../../scripts/smoke-test/scenarios/incident-io.js';
import { PROVIDERS } from '../index.js';

// Drives the incident.io smoke scenario with a stand-in `call`, so its coverage
// and its limits on real data can be checked without a live workspace.

const provider = PROVIDERS.find(entry => entry.integrationId === 'incident-io')!;
if (provider.transport === 'mcp') throw new Error('incident-io unexpectedly uses MCP');
const tools = provider.createTools({ connectionId: 'connection' });

/** Writes the scenario makes to the selected incident, and to the records it created there. */
const LIFECYCLE_WRITES = [
  'incident_io_create_action',
  'incident_io_update_action',
  'incident_io_delete_action',
  'incident_io_create_follow_up',
  'incident_io_update_follow_up',
  'incident_io_connect_follow_up_external_issue',
  'incident_io_delete_follow_up',
  'incident_io_create_incident_attachment',
  'incident_io_delete_incident_attachment',
];

/** Every other write, with the made-up ids it must target so it can't change real data. */
const SYNTHETIC_WRITES: Record<string, object> = {
  incident_io_create_alert_note: { body: { alert_id: 'alert-smoke-run-1' } },
  incident_io_update_alert_note: { id: 'note-smoke-run-1' },
  incident_io_delete_alert_note: { id: 'note-smoke-run-1' },
  incident_io_create_alert_attachment: { body: { alert_id: 'alert-smoke-run-1' } },
  incident_io_delete_alert_attachment: { id: 'attachment-smoke-run-1' },
  incident_io_create_incident: { body: { severity_id: 'severity-smoke-run-1' } },
  incident_io_update_incident: { id: 'incident-smoke-run-1' },
  incident_io_create_incident_update: { body: { incident_id: 'incident-smoke-run-1' } },
  incident_io_create_incident_timeline_item: { body: { incident_id: 'incident-smoke-run-1' } },
  incident_io_update_incident_timeline_item: { id: 'timeline-smoke-run-1' },
  incident_io_create_incident_alert: { body: { alert_id: 'alert-smoke-run-1', incident_id: 'incident-smoke-run-1' } },
  incident_io_transition_incident_alert: { id: 'incident-alert-smoke-run-1' },
  incident_io_add_alert_tags: { id: 'alert-smoke-run-1' },
  incident_io_set_alert_tags: { id: 'alert-smoke-run-1' },
  incident_io_remove_alert_tags: { id: 'alert-smoke-run-1' },
  incident_io_resolve_alert: { id: 'alert-smoke-run-1' },
};

async function runScenario({ failOn }: { failOn?: string } = {}) {
  const calls: Array<{ toolId: string; input: unknown }> = [];
  const errors: string[] = [];
  const attachments = [{ id: 'real-attachment' }];
  const steps = await incidentIoScenario.run({
    integrationId: 'incident-io',
    tools,
    allTools: tools,
    runId: 'run-1',
    log: { info() {}, warn() {}, error: (message: string) => errors.push(message) },
    call: async (toolId: string, input: { id?: string }) => {
      calls.push({ toolId, input });
      if (toolId === failOn) throw new Error('status=500');
      if (toolId === 'incident_io_list_incident_attachments') return { incident_attachments: [...attachments] };
      if (toolId === 'incident_io_create_incident_attachment') {
        attachments.push({ id: 'created-attachment' });
        return { incident_attachment: { id: 'created-attachment' } };
      }
      if (toolId === 'incident_io_delete_incident_attachment') {
        const index = attachments.findIndex(attachment => attachment.id === input.id);
        if (index === -1) throw new Error('status=404');
        attachments.splice(index, 1);
        return {};
      }
      const listed = toolId.match(/^incident_io_list_(.+)$/)?.[1];
      if (listed) return { [listed]: [{ id: `real-${listed}` }] };
      return { action: { id: 'created-action' }, follow_up: { id: 'created-follow-up' } };
    },
  } as unknown as ScenarioContext);
  return { steps, calls, errors, attachments };
}

describe('incident.io smoke scenario', () => {
  it('covers every tool', async () => {
    const { steps, calls } = await runScenario();

    expect(steps.filter(step => step.status !== 'pass')).toEqual([]);
    expect(new Set(steps.map(step => step.toolId))).toEqual(new Set(Object.keys(tools)));
    expect(calls).toContainEqual({
      toolId: 'incident_io_list_escalations',
      input: { incident_id: 'real-incidents', page_size: 5 },
    });
  });

  it('lists every write as either its own lifecycle or synthetic only', async () => {
    const { calls } = await runScenario();
    const writes = calls.filter(call => !/^incident_io_(list|get)_/.test(call.toolId)).map(call => call.toolId);

    expect(new Set(writes)).toEqual(new Set([...LIFECYCLE_WRITES, ...Object.keys(SYNTHETIC_WRITES)]));
  });

  it.each(Object.entries(SYNTHETIC_WRITES))('%s only targets made-up ids', async (toolId, target) => {
    const { calls } = await runScenario();
    const inputs = calls.filter(call => call.toolId === toolId).map(call => call.input);

    expect(inputs).toEqual([expect.anything()]);
    expect(inputs[0]).toMatchObject(target);
  });

  it('edits, reads and deletes the follow-up it creates', async () => {
    const { calls } = await runScenario();

    for (const toolId of [
      'incident_io_update_follow_up',
      'incident_io_get_follow_up',
      'incident_io_delete_follow_up',
    ]) {
      expect(calls.find(call => call.toolId === toolId)?.input).toMatchObject({ id: 'created-follow-up' });
    }
  });

  it('removes the link it adds to the incident and leaves existing links alone', async () => {
    const { calls, attachments } = await runScenario();

    expect(calls.find(call => call.toolId === 'incident_io_create_incident_attachment')?.input).toMatchObject({
      body: { incident_id: 'real-incidents', resource: { resource_type: 'arbitrary_url' } },
    });
    expect(attachments).toEqual([{ id: 'real-attachment' }]);
  });

  it('still removes the link when finding it fails', async () => {
    const { steps, attachments } = await runScenario({ failOn: 'incident_io_list_incident_attachments' });

    expect(steps.find(step => step.name === 'find created incident attachment')?.status).toBe('fail');
    expect(attachments).toEqual([{ id: 'real-attachment' }]);
  });

  it('fails and logs the link id when it cannot be removed', async () => {
    const { steps, errors } = await runScenario({ failOn: 'incident_io_delete_incident_attachment' });

    expect(steps.find(step => step.name === 'delete incident attachment')?.status).toBe('fail');
    expect(errors).toEqual([expect.stringContaining('created-attachment')]);
  });
});
