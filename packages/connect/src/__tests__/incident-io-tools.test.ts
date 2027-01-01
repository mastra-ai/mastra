import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { RequestContext } from '@mastra/core/request-context';
import { isValidationError } from '@mastra/core/tools';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { PROVIDERS } from '../index.js';

const PROXY_PREFIX = '/v2/connections/connection/proxy';
const at = '2026-01-01T00:00:00Z';

const note = {
  id: 'note-1',
  alert_id: 'alert-1',
  content: 'Disk is full',
  created_at: at,
  updated_at: at,
  creator: { api_key: { id: 'key-1', name: 'Agent' } },
  images: [],
};
const alertAttachment = {
  id: 'attachment-1',
  alert_id: 'alert-1',
  title: 'Logs',
  url: 'https://logs.example.com/1',
  created_at: at,
};
const incidentAttachment = {
  id: 'attachment-2',
  incident_id: 'incident-1',
  resource: {
    external_id: 'https://logs.example.com/1',
    permalink: 'https://logs.example.com/1',
    resource_type: 'arbitrary_url',
    title: 'Logs',
  },
};
const escalation = {
  id: 'escalation-1',
  title: 'Disk full',
  description: 'Disk is full',
  status: 'triggered',
  urgency: { id: 'urgency-1', name: 'High' },
  creator: { alert: { id: 'alert-1', title: 'Disk full' } },
  events: [{ id: 'event-1', event: 'notified_users', occurred_at: at, users: [{ id: 'user-1', name: 'Sam' }] }],
  related_alerts: [],
  related_incidents: [],
  created_at: at,
  updated_at: at,
};
const escalationPath = {
  id: 'path-1',
  name: 'Primary',
  kind: 'standalone',
  current_responders: [{ id: 'user-1', name: 'Sam' }],
  path: [{ id: 'node-1', type: 'level', level: { targets: [] } }],
  team_ids: [],
};
const page = { pagination_meta: { after: 'cursor-2', page_size: 1 } };

interface Case {
  tool: string;
  input: Record<string, unknown>;
  method: string;
  target: string;
  body?: unknown;
  response?: Record<string, unknown>;
}

const cases: Case[] = [
  {
    tool: 'list_alert_notes',
    input: { alert_id: 'alert-1', page_size: 1, after: 'cursor-1' },
    method: 'GET',
    target: '/v1/alert_notes?alert_id=alert-1&page_size=1&after=cursor-1',
    response: { alert_notes: [note], ...page },
  },
  {
    tool: 'get_alert_note',
    input: { id: 'note/1' },
    method: 'GET',
    target: '/v1/alert_notes/note%2F1',
    response: { alert_note: note },
  },
  {
    tool: 'create_alert_note',
    input: { body: { alert_group_id: 'group-1', content: 'Disk is full' } },
    method: 'POST',
    target: '/v1/alert_notes',
    body: { alert_group_id: 'group-1', content: 'Disk is full' },
    response: { alert_note: note },
  },
  {
    tool: 'update_alert_note',
    input: { id: 'note-1', body: { content: 'Resolved' } },
    method: 'PUT',
    target: '/v1/alert_notes/note-1',
    body: { content: 'Resolved' },
    response: { alert_note: note },
  },
  { tool: 'delete_alert_note', input: { id: 'note-1' }, method: 'DELETE', target: '/v1/alert_notes/note-1' },
  {
    tool: 'list_alert_attachments',
    input: { alert_group_id: 'group-1' },
    method: 'GET',
    target: '/v2/alert_attachments?alert_group_id=group-1',
    response: { alert_attachments: [alertAttachment], ...page },
  },
  {
    tool: 'create_alert_attachment',
    input: { body: { alert_id: 'alert-1', url: 'https://logs.example.com/1', title: 'Logs' } },
    method: 'POST',
    target: '/v2/alert_attachments',
    body: { alert_id: 'alert-1', url: 'https://logs.example.com/1', title: 'Logs' },
    response: { alert_attachment: alertAttachment },
  },
  {
    tool: 'delete_alert_attachment',
    input: { id: 'attachment-1' },
    method: 'DELETE',
    target: '/v2/alert_attachments/attachment-1',
  },
  {
    tool: 'list_incident_attachments',
    input: { external_id: '42', resource_type: 'github_pull_request' },
    method: 'GET',
    target: '/v1/incident_attachments?external_id=42&resource_type=github_pull_request',
    response: { incident_attachments: [incidentAttachment] },
  },
  {
    tool: 'create_incident_attachment',
    input: {
      body: {
        incident_id: 'incident-1',
        resource: { resource_type: 'arbitrary_url', url: 'https://logs.example.com/1', title: 'Logs' },
      },
    },
    method: 'POST',
    target: '/v1/incident_attachments',
    body: {
      incident_id: 'incident-1',
      resource: { resource_type: 'arbitrary_url', url: 'https://logs.example.com/1', title: 'Logs' },
    },
    response: { incident_attachment: incidentAttachment },
  },
  {
    tool: 'delete_incident_attachment',
    input: { id: 'attachment-2' },
    method: 'DELETE',
    target: '/v1/incident_attachments/attachment-2',
  },
  {
    tool: 'list_incident_relationships',
    input: { incident_id: 'incident-1' },
    method: 'GET',
    target: '/v1/incident_relationships?incident_id=incident-1',
    response: {
      incident_relationships: [
        { id: 'relationship-1', incident: { id: 'incident-2', external_id: 2, name: 'Disk full' } },
      ],
      ...page,
    },
  },
  {
    tool: 'list_incident_activity_log_entries',
    input: { incident_id: 'incident-1' },
    method: 'GET',
    target: '/v2/incident_activity_log_entries?incident_id=incident-1',
    response: {
      incident_activity_log_entries: [
        {
          id: 'entry-1',
          incident_id: 'incident-1',
          type: 'status_change',
          title: 'Status changed',
          content: { status_change: {} },
          occurred_at: at,
          created_at: at,
        },
      ],
      ...page,
    },
  },
  {
    tool: 'list_call_sessions',
    input: { incident_id: 'incident-1' },
    method: 'GET',
    target: '/v2/call_sessions?incident_id=incident-1',
    response: { call_sessions: [{ id: 'call-1', incident_id: 'incident-1', started_at: at }], ...page },
  },
  {
    tool: 'list_call_transcript_entries',
    input: { call_session_id: 'call-1' },
    method: 'GET',
    target: '/v2/call_transcript_entries?call_session_id=call-1',
    response: {
      call_transcript_entries: [
        { id: 'line-1', participant_name: 'Sam', content: 'Restarting it', medium: 'spoken', timestamp: at },
      ],
      ...page,
    },
  },
  {
    tool: 'list_maintenance_windows',
    input: { status: 'active' },
    method: 'GET',
    target: '/v1/maintenance_windows?status=active',
    response: {
      maintenance_windows: [
        { id: 'window-1', name: 'Upgrade', start_at: at, end_at: at, alert_condition_groups: [{ conditions: [] }] },
      ],
      ...page,
    },
  },
  {
    tool: 'list_escalations',
    input: { alert_id: 'alert-1', incident_id: 'incident-1', status: ['pending', 'triggered'] },
    method: 'GET',
    target:
      '/v3/escalations?alert[one_of]=alert-1&incident[one_of]=incident-1&status[one_of]=pending&status[one_of]=triggered',
    response: { escalations: [escalation], ...page },
  },
  {
    tool: 'get_escalation',
    input: { id: 'escalation-1' },
    method: 'GET',
    target: '/v3/escalations/escalation-1',
    response: { escalation },
  },
  {
    tool: 'list_escalation_paths',
    input: { page_size: 25 },
    method: 'GET',
    target: '/v3/escalation_paths?page_size=25',
    response: { escalation_paths: [escalationPath], ...page },
  },
  {
    tool: 'get_escalation_path',
    input: { id: 'path-1' },
    method: 'GET',
    target: '/v3/escalation_paths/path-1',
    response: { escalation_path: escalationPath },
  },
  {
    tool: 'list_status_pages',
    input: { page_size: 1, after: 'cursor-1' },
    method: 'GET',
    target: '/v2/status_pages?page_size=1&after=cursor-1',
    response: {
      status_pages: [{ id: 'status-page-1', name: 'Acme', public_url: 'https://status.example.com' }],
      ...page,
    },
  },
  {
    tool: 'list_status_page_incidents',
    input: { status_page_id: 'status-page-1', start_at: at, end_at: at, page_size: 1, after: 'cursor-1' },
    method: 'GET',
    target: `/v2/status_page_incidents?status_page_id=status-page-1&start_at=${at}&end_at=${at}&page_size=1&after=cursor-1`,
    response: {
      status_page_incidents: [
        {
          id: 'status-incident-1',
          status_page_id: 'status-page-1',
          name: 'Slow checkout',
          incident_status: 'investigating',
          published_at: at,
          component_impacts: [{ component_id: 'component-1', component_status: 'partial_outage', start_at: at }],
          updates: [
            { id: 'update-1', incident_status: 'investigating', message: 'Checkout is slow', published_at: at },
          ],
        },
      ],
      ...page,
    },
  },
];

describe('hand-written incident.io tools', () => {
  let server: Server;
  let baseUrl: string;
  let requests: Array<{ method?: string; target: string; body?: unknown }>;
  let status: number;
  let answer: unknown;

  beforeAll(async () => {
    server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      requests.push({
        method: request.method,
        target: (request.url ?? '').slice(PROXY_PREFIX.length),
        ...(raw && { body: JSON.parse(raw) }),
      });
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(answer === undefined ? undefined : JSON.stringify(answer));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise(resolve => server.close(resolve)));

  beforeEach(() => {
    requests = [];
    status = 200;
    answer = undefined;
  });

  function run(tool: string, input: unknown): Promise<unknown> {
    const provider = PROVIDERS.find(entry => entry.integrationId === 'incident-io')!;
    if (provider.transport === 'mcp') throw new Error('incident-io unexpectedly uses MCP');
    const tools = provider.createTools({ connectionId: 'connection', client: { baseUrl, accessToken: 'token' } });
    return tools[`incident_io_${tool}`]!.execute!(input as never, { requestContext: new RequestContext() } as never);
  }

  it.each(cases)('$tool sends the documented request', async ({ tool, input, method, target, body, response }) => {
    status = response ? 200 : 204;
    answer = response;

    const result = await run(tool, input);

    expect(
      requests.map(request => ({ ...request, target: decodeURIComponent(request.target.replace(/%2F/g, '%252F')) })),
    ).toEqual([{ method, target, ...(body !== undefined && { body }) }]);
    expect(result).toEqual({
      ...response,
      ...(response?.pagination_meta !== undefined && { next_cursor: 'cursor-2' }),
    });
  });

  it.each([
    ['list_alert_notes', {}],
    ['list_alert_notes', { alert_id: 'alert-1', alert_group_id: 'group-1' }],
    ['create_alert_note', { body: { content: 'Disk is full' } }],
    ['list_alert_attachments', {}],
    ['create_alert_attachment', { body: { alert_id: 'a', alert_group_id: 'g', url: 'https://example.com' } }],
    ['list_incident_attachments', {}],
    ['list_status_page_incidents', {}],
    ['list_status_page_incidents', { status_page_id: 'status-page-1', start_at: 'yesterday' }],
    ['list_incident_attachments', { external_id: '42' }],
    ['create_incident_attachment', { body: { incident_id: 'i', resource: { resource_type: 'jira_issue' } } }],
    [
      'create_incident_attachment',
      { body: { incident_id: 'i', resource: { resource_type: 'arbitrary_url', external_id: '42' } } },
    ],
    [
      'create_incident_attachment',
      { body: { incident_id: 'i', resource: { resource_type: 'jira_issue', external_id: '42', title: 'Bug' } } },
    ],
  ])('%s rejects %j before sending it', async (tool, input) => {
    expect(isValidationError(await run(tool, input))).toBe(true);
    expect(requests).toEqual([]);
  });

  it.each([
    ['create_alert_note', { body: { alert_id: 'alert-1', content: 'Disk is full' } }],
    ['create_alert_attachment', { body: { alert_id: 'alert-1', url: 'https://example.com' } }],
    [
      'create_incident_attachment',
      { body: { incident_id: 'i', resource: { resource_type: 'jira_issue', external_id: '42' } } },
    ],
  ])('%s does not repeat a write that may have gone through', async (tool, input) => {
    status = 502;
    answer = { error: 'bad gateway' };
    await expect(run(tool, input)).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });
});
