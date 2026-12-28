import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiCommandDescriptor } from './types';
import { API_COMMANDS, executeDescriptor, registerApiCommand } from './index';

const fetchMock = vi.fn();
let stdout = '';
let stderr = '';

beforeEach(() => {
  registerApiCommand(new Command());
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  stdout = '';
  stderr = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: any) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: any) => {
    stderr += String(chunk);
    return true;
  });
  process.exitCode = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  process.exitCode = undefined;
});

describe('api command registration', () => {
  it('only exposes --schema on commands that accept JSON input', () => {
    const program = new Command();
    registerApiCommand(program);

    const api = program.commands.find(command => command.name() === 'api');
    const agent = api?.commands.find(command => command.name() === 'agent');
    const agentList = agent?.commands.find(command => command.name() === 'list');
    const agentGet = agent?.commands.find(command => command.name() === 'get');
    const agentRun = agent?.commands.find(command => command.name() === 'run');

    expect(api?.helpInformation()).not.toContain('--schema');
    expect(agentList?.helpInformation()).toContain('--schema');
    expect(agentRun?.helpInformation()).toContain('--schema');
    expect(agentGet?.helpInformation()).not.toContain('--schema');
  });

  it('exposes trace list, get, span, and query commands', () => {
    const program = new Command();
    registerApiCommand(program);

    const api = program.commands.find(command => command.name() === 'api');
    const trace = api?.commands.find(command => command.name() === 'trace');
    const traceGet = trace?.commands.find(command => command.name() === 'get');
    const traceQuery = trace?.commands.find(command => command.name() === 'query');

    expect(trace?.commands.find(command => command.name() === 'list')?.helpInformation()).toContain('--verbose');
    expect(traceGet?.helpInformation()).toContain('--verbose');
    expect(trace?.commands.find(command => command.name() === 'span')?.description()).toBe('Get a trace span');
    expect(traceQuery?.helpInformation()).toContain('--schema');
    expect(traceQuery?.helpInformation()).not.toContain('--verbose');
    expect(API_COMMANDS.traceList).toMatchObject({ method: 'GET', path: '/observability/traces/light' });
    expect(API_COMMANDS.traceGet).toMatchObject({ method: 'GET', path: '/observability/traces/:traceId/light' });
    expect(API_COMMANDS.traceSpan).toMatchObject({
      method: 'GET',
      path: '/observability/traces/:traceId/spans/:spanId',
    });
    expect(API_COMMANDS.traceQuery).toMatchObject({
      method: 'POST',
      path: '/observability/traces/query',
      acceptsInput: true,
      inputRequired: true,
      list: false,
    });
  });

  it('exposes the trace aggregate command with schema discovery and examples', () => {
    const program = new Command();
    registerApiCommand(program);

    const api = program.commands.find(command => command.name() === 'api');
    const trace = api?.commands.find(command => command.name() === 'trace');
    const traceAggregate = trace?.commands.find(command => command.name() === 'aggregate');
    let help = '';
    traceAggregate?.configureOutput({ writeOut: chunk => (help += chunk) });
    traceAggregate?.outputHelp();

    expect(traceAggregate?.description()).toBe('Aggregate observability traces into grouped measures');
    expect(help).toContain('--schema');
    expect(help).toContain('"groupBy":["entityName"],"measures":["count","errorRate"]');
    expect(help).toContain('"orderBy":{"field":"cost.sum","direction":"desc"},"limit":10');
    expect(help).toContain('"interval":"1d","measures":["count","duration.p95"]');
    expect(API_COMMANDS.traceAggregate).toMatchObject({
      method: 'POST',
      path: '/observability/traces/aggregate',
      acceptsInput: true,
      inputRequired: true,
      list: false,
    });
  });

  it('exposes span query and aggregate commands with schema discovery and examples', () => {
    const program = new Command();
    registerApiCommand(program);

    const api = program.commands.find(command => command.name() === 'api');
    const span = api?.commands.find(command => command.name() === 'span');
    const spanQuery = span?.commands.find(command => command.name() === 'query');
    const spanAggregate = span?.commands.find(command => command.name() === 'aggregate');
    let queryHelp = '';
    spanQuery?.configureOutput({ writeOut: chunk => (queryHelp += chunk) });
    spanQuery?.outputHelp();
    let aggregateHelp = '';
    spanAggregate?.configureOutput({ writeOut: chunk => (aggregateHelp += chunk) });
    spanAggregate?.outputHelp();

    expect(span?.description()).toBe('Query and aggregate observability spans');
    expect(spanQuery?.description()).toBe('Query observability spans with advanced predicates');
    expect(queryHelp).toContain('--schema');
    expect(queryHelp).not.toContain('--verbose');
    expect(queryHelp).toContain('{"op":"eq","left":{"path":"status"},"right":{"literal":"error"}}');
    expect(queryHelp).toContain('{"op":"eq","left":{"path":"entityName"},"right":{"literal":"weather-agent"}}');
    expect(queryHelp).toContain('"page":{"limit":50,"after":"NEXT_CURSOR"}');
    expect(spanAggregate?.description()).toBe('Aggregate observability spans into grouped measures');
    expect(aggregateHelp).toContain('--schema');
    expect(aggregateHelp).toContain('"groupBy":["status"],"interval":"1d","measures":["count"]');
    expect(aggregateHelp).toContain(
      '"groupBy":["entityName"],"measures":["count","errorRate","duration.p95"],"orderBy":{"field":"errorRate","direction":"desc"},"limit":10',
    );
    expect(aggregateHelp).toContain('"groupBy":["rootEntityName"],"measures":["tokens.total.sum","cost.sum"]');
    expect(API_COMMANDS.spanQuery).toMatchObject({
      method: 'POST',
      path: '/observability/spans/query',
      acceptsInput: true,
      inputRequired: true,
      list: false,
    });
    expect(API_COMMANDS.spanAggregate).toMatchObject({
      method: 'POST',
      path: '/observability/spans/aggregate',
      acceptsInput: true,
      inputRequired: true,
      list: false,
    });
  });

  it('marks word-search help examples as Mastra Platform only, directly above the command', async () => {
    const renderHelp = async (group: string) => {
      let help = '';
      const program = new Command()
        .exitOverride()
        .configureOutput({ writeOut: text => (help += text), writeErr: () => {} });
      registerApiCommand(program);
      await program.parseAsync(['node', 'mastra', 'api', group, 'query', '--help']).catch(() => {});
      return help;
    };

    for (const group of ['trace', 'span']) {
      const lines = (await renderHelp(group)).split('\n');
      const searchLine = lines.findIndex(line => line.includes('"op":"hasAllTokens"'));
      expect(searchLine).toBeGreaterThan(0);
      expect(lines[searchLine - 1]).toBe(
        '  # Word search (hasAllTokens) works only on Mastra Platform; self-hosted servers reject it.',
      );
      expect(lines.filter(line => line.trimStart().startsWith('#'))).toHaveLength(1);
    }
  });

  it('exposes score and feedback deletion commands', () => {
    const program = new Command();
    registerApiCommand(program);

    const api = program.commands.find(command => command.name() === 'api');
    const score = api?.commands.find(command => command.name() === 'score');
    const feedback = api?.commands.find(command => command.name() === 'feedback');

    expect(score?.commands.find(command => command.name() === 'delete')?.helpInformation()).toContain('[input]');
    expect(feedback?.commands.find(command => command.name() === 'delete')?.helpInformation()).toContain('[input]');
    expect(API_COMMANDS.scoreDelete).toMatchObject({
      method: 'DELETE',
      path: '/observability/scores',
      inputRequired: true,
    });
    expect(API_COMMANDS.feedbackDelete).toMatchObject({
      method: 'DELETE',
      path: '/observability/feedback',
      inputRequired: true,
    });
  });
});

describe('api command executor', () => {
  it('sends explicit URL requests without implicit auth and wraps list output', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([{ id: 'agent-1' }]));

    await executeDescriptor(API_COMMANDS.agentList, [], undefined, {
      url: 'https://example.com',
      header: [],
      timeout: '5000',
      pretty: false,
    });

    expect(fetchMock).toHaveBeenCalledWith('https://example.com/api/agents', {
      method: 'GET',
      headers: {},
      signal: expect.any(AbortSignal),
    });
    expect(JSON.parse(stdout)).toEqual({
      data: [{ id: 'agent-1' }],
      page: { total: 1, page: 0, perPage: 1, hasMore: false },
    });
    expect(stderr).toBe('');
    expect(process.exitCode).toBeUndefined();
  });

  it('adds a local-server hint when hosted observability rejects the request', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized' }, { status: 401 }));

    await executeDescriptor(API_COMMANDS.traceList, [], undefined, {
      url: 'https://observability.mastra.ai',
      header: ['Authorization: Bearer explicit', 'X-Mastra-Project-Id: project-1'],
      pretty: false,
    });

    const { error } = JSON.parse(stderr);
    expect(error.code).toBe('HTTP_ERROR');
    expect(error.details.status).toBe(401);
    expect(error.details.hint).toContain('--url http://localhost:4111');
    expect(process.exitCode).toBe(1);
  });

  it('does not add the observability hint for other targets', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized' }, { status: 401 }));

    await executeDescriptor(API_COMMANDS.traceList, [], undefined, {
      url: 'https://example.com',
      header: [],
      pretty: false,
    });

    expect(JSON.parse(stderr).error.details.hint).toBeUndefined();
  });

  it('forwards --header values to API requests', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([{ id: 'agent-1' }]));

    await executeDescriptor(API_COMMANDS.agentList, [], undefined, {
      url: 'https://example.com',
      header: ['Authorization: Bearer cli-test-token', 'X-Test-Run: auth-smoke'],
      pretty: false,
    });

    expect(fetchMock).toHaveBeenCalledWith('https://example.com/api/agents', {
      method: 'GET',
      headers: { Authorization: 'Bearer cli-test-token', 'X-Test-Run': 'auth-smoke' },
      signal: expect.any(AbortSignal),
    });
    expect(JSON.parse(stdout)).toEqual({
      data: [{ id: 'agent-1' }],
      page: { total: 1, page: 0, perPage: 1, hasMore: false },
    });
  });

  it('routes requests through --server-api-prefix', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([{ id: 'agent-1' }]));

    const program = new Command();
    registerApiCommand(program);

    await program.parseAsync([
      'node',
      'mastra',
      'api',
      '--url',
      'https://example.com',
      '--server-api-prefix',
      '/api/mastra-studio',
      'agent',
      'list',
    ]);

    expect(fetchMock).toHaveBeenCalledWith('https://example.com/api/mastra-studio/agents', {
      method: 'GET',
      headers: {},
      signal: expect.any(AbortSignal),
    });
  });

  it('routes origin descriptors outside the API prefix while preserving shared options', async () => {
    const descriptor: ApiCommandDescriptor = {
      key: 'rootItemList',
      name: 'root-item list',
      description: 'List root-level items',
      method: 'GET',
      path: '/web/items',
      positionals: [],
      acceptsInput: true,
      inputRequired: false,
      list: true,
      responseShape: { kind: 'array' },
      queryParams: ['status'],
      bodyParams: [],
      routePlacement: 'origin',
    };
    fetchMock.mockResolvedValueOnce(jsonResponse([{ id: 'item-1' }]));

    await executeDescriptor(descriptor, [], '{"status":"open"}', {
      url: 'https://example.com',
      serverApiPrefix: '/custom-api',
      header: ['X-Test-Run: root-route'],
      timeout: '2500',
      pretty: true,
    });

    expect(fetchMock).toHaveBeenCalledWith('https://example.com/web/items?status=open', {
      method: 'GET',
      headers: { 'X-Test-Run': 'root-route' },
      signal: expect.any(AbortSignal),
    });
    expect(stdout).toBe(
      `${JSON.stringify(
        {
          data: [{ id: 'item-1' }],
          page: { total: 1, page: 0, perPage: 1, hasMore: false },
        },
        null,
        2,
      )}\n`,
    );
  });

  it('runs Factory project list through the shared flags and normalizes the generated projects shape', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ projects: [{ id: 'project-1', name: 'Factory One' }] }));

    const program = new Command();
    registerApiCommand(program);
    await program.parseAsync([
      'node',
      'mastra',
      'api',
      '--url',
      'https://example.com',
      '--server-api-prefix',
      '/custom-api',
      '--header',
      'Authorization: Bearer factory-token',
      '--header',
      'X-Test-Run: factory-list',
      '--timeout',
      '2500',
      '--pretty',
      'factory',
      'project',
      'list',
    ]);

    expect(fetchMock).toHaveBeenCalledWith('https://example.com/web/factory/projects', {
      method: 'GET',
      headers: { Authorization: 'Bearer factory-token', 'X-Test-Run': 'factory-list' },
      signal: expect.any(AbortSignal),
    });
    expect(stdout).toBe(
      `${JSON.stringify(
        {
          data: [{ id: 'project-1', name: 'Factory One' }],
          page: { total: 1, page: 0, perPage: 1, hasMore: false },
        },
        null,
        2,
      )}\n`,
    );
  });

  it('splits Factory project updates and governed transitions into root-level path and body fields', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ id: 'project-1', name: 'Renamed Factory' }))
      .mockResolvedValueOnce(jsonResponse({ workItem: { id: 'work-item-1', stage: 'planning', revision: 2 } }));

    await executeDescriptor(API_COMMANDS.factoryProjectUpdate, ['project-1'], '{"name":"Renamed Factory"}', {
      url: 'https://example.com',
      serverApiPrefix: '/custom-api',
      header: [],
      pretty: false,
    });
    stdout = '';
    await executeDescriptor(
      API_COMMANDS['factoryWork-itemTransition'],
      ['project-1', 'work-item-1'],
      '{"board":"work","stage":"planning","requestId":"00000000-0000-4000-8000-000000000000","cause":"manual","expectedRevision":1}',
      { url: 'https://example.com', header: [], pretty: false },
    );

    expect(fetchMock).toHaveBeenNthCalledWith(1, 'https://example.com/web/factory/projects/project-1', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      signal: expect.any(AbortSignal),
      body: JSON.stringify({ name: 'Renamed Factory' }),
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://example.com/web/factory/projects/project-1/work-items/work-item-1/transition',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: expect.any(AbortSignal),
        body: JSON.stringify({
          board: 'work',
          stage: 'planning',
          requestId: '00000000-0000-4000-8000-000000000000',
          cause: 'manual',
          expectedRevision: 1,
        }),
      },
    );
  });

  it('preserves companion fields in Factory work-item, decision, and attention list responses', async () => {
    const workItems = { workItems: [{ id: 'work-item-1' }], runningSessionIds: ['session-1'] };
    const decisions = { decisions: [{ id: 'decision-1' }], nextCursor: 'decision-cursor' };
    const attention = {
      items: [{ kind: 'automation-failed', sourceId: 'decision-1' }],
      unreadCount: 1,
      nextCursor: 'attention-cursor',
    };
    fetchMock
      .mockResolvedValueOnce(jsonResponse(workItems))
      .mockResolvedValueOnce(jsonResponse(decisions))
      .mockResolvedValueOnce(jsonResponse(attention));

    await executeDescriptor(API_COMMANDS['factoryWork-itemList'], ['project-1'], undefined, {
      url: 'https://example.com',
      header: [],
      pretty: false,
    });
    expect(JSON.parse(stdout)).toEqual({ data: workItems });
    stdout = '';
    await executeDescriptor(API_COMMANDS.factoryDecisionList, ['project-1'], '{"limit":10}', {
      url: 'https://example.com',
      header: [],
      pretty: false,
    });
    expect(JSON.parse(stdout)).toEqual({ data: decisions });
    stdout = '';
    await executeDescriptor(API_COMMANDS.factoryAttentionList, ['project-1'], '{"view":"unread","limit":20}', {
      url: 'https://example.com',
      header: [],
      pretty: false,
    });
    expect(JSON.parse(stdout)).toEqual({ data: attention });

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://example.com/web/factory/projects/project-1/decisions?limit=10',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      'https://example.com/web/factory/projects/project-1/attention?view=unread&limit=20',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('sends the filters of Factory work-item list in the request URL', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ workItems: [{ id: 'work-item-1' }], runningSessionIds: [] }));

    await executeDescriptor(
      API_COMMANDS['factoryWork-itemList'],
      ['project-1'],
      '{"started":"false","q":"login flow","limit":10}',
      { url: 'https://example.com', header: [], pretty: false },
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.com/web/factory/projects/project-1/work-items?started=false&q=login+flow&limit=10',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('sends a list filter of Factory list commands as one query parameter per value', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ workItems: [{ id: 'work-item-1' }], runningSessionIds: [] }))
      .mockResolvedValueOnce(jsonResponse({ items: [], unreadCount: 0 }));

    await executeDescriptor(API_COMMANDS['factoryWork-itemList'], ['project-1'], '{"source":["a","b"]}', {
      url: 'https://example.com',
      header: [],
      pretty: false,
    });
    await executeDescriptor(
      API_COMMANDS.factoryAttentionList,
      ['project-1'],
      '{"view":"unread","kind":["automation-failed","agent-waiting"]}',
      { url: 'https://example.com', header: [], pretty: false },
    );

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://example.com/web/factory/projects/project-1/work-items?source=a&source=b',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://example.com/web/factory/projects/project-1/attention?view=unread&kind=automation-failed&kind=agent-waiting',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('executes Factory decision actions at the resolved origin', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));

    await executeDescriptor(API_COMMANDS.factoryDecisionApprove, ['project-1', 'decision-1'], undefined, {
      url: 'https://example.com',
      header: [],
      pretty: false,
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.com/web/factory/projects/project-1/decisions/decision-1/approve',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('uses the configured API prefix for implicit localhost probing but not for Factory requests', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ routes: [] }))
      .mockResolvedValueOnce(jsonResponse({ workItem: { id: 'work-item-1', revision: 2 } }));

    await executeDescriptor(
      API_COMMANDS['factoryWork-itemTransition'],
      ['project-1', 'work-item-1'],
      '{"board":"work","stage":"planning","requestId":"00000000-0000-4000-8000-000000000000","cause":"manual","expectedRevision":1}',
      { serverApiPrefix: '/custom-api', header: [], pretty: false },
    );

    expect(fetchMock).toHaveBeenNthCalledWith(1, 'http://localhost:4111/custom-api/system/api-schema', {
      method: 'GET',
      signal: expect.any(AbortSignal),
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'http://localhost:4111/web/factory/projects/project-1/work-items/work-item-1/transition',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('prints generated Factory schemas without requesting the target schema manifest', async () => {
    await executeDescriptor(API_COMMANDS['factoryWork-itemTransition'], [], undefined, {
      url: 'https://example.com',
      header: [],
      pretty: false,
      schema: true,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(stdout)).toMatchObject({
      command: 'mastra api factory work-item transition <id> <workItemId> <input>',
      method: 'POST',
      path: '/web/factory/projects/:id/work-items/:workItemId/transition',
      input: { required: true, source: 'body' },
      schemas: {
        pathParams: { type: 'object' },
        body: { type: 'object' },
      },
    });
  });

  it('runs an agent with JSON body and writes concise normalized output', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        text: 'hello',
        totalUsage: { totalTokens: 12 },
        spanId: 'span-1',
        messages: [{ role: 'assistant', content: 'hello' }],
        dbMessages: [{ role: 'assistant', content: 'hello' }],
      }),
    );

    await executeDescriptor(API_COMMANDS.agentRun, ['agent-1'], '{"messages":[{"role":"user","content":"hi"}]}', {
      url: 'https://example.com/api',
      header: [],
      pretty: false,
    });

    expect(fetchMock).toHaveBeenCalledWith('https://example.com/api/agents/agent-1/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: expect.any(AbortSignal),
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(JSON.parse(stdout)).toEqual({ data: { text: 'hello', usage: { totalTokens: 12 }, spanId: 'span-1' } });
  });

  it('sends score and feedback deletion filters in request bodies', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ success: true }));

    await executeDescriptor(
      API_COMMANDS.scoreDelete,
      [],
      '{"scoreIds":["score_123"],"organizationId":"org_123","resourceId":"resource_123"}',
      { url: 'https://example.com', header: [], pretty: false },
    );
    await executeDescriptor(
      API_COMMANDS.feedbackDelete,
      [],
      '{"feedbackIds":["feedback_123"],"organizationId":"org_123"}',
      { url: 'https://example.com', header: [], pretty: false },
    );

    expect(fetchMock).toHaveBeenNthCalledWith(1, 'https://example.com/api/observability/scores', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      signal: expect.any(AbortSignal),
      body: JSON.stringify({
        scoreIds: ['score_123'],
        organizationId: 'org_123',
        resourceId: 'resource_123',
      }),
    });
    expect(fetchMock).toHaveBeenNthCalledWith(2, 'https://example.com/api/observability/feedback', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      signal: expect.any(AbortSignal),
      body: JSON.stringify({ feedbackIds: ['feedback_123'], organizationId: 'org_123' }),
    });
  });

  it('does not treat JSON input as an identity argument', async () => {
    const program = new Command();
    registerApiCommand(program);

    await program.parseAsync([
      'node',
      'mastra',
      'api',
      '--url',
      'https://example.com/api',
      'agent',
      'run',
      '{"messages":[{"role":"user","content":"hi"}]}',
    ]);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(stderr)).toMatchObject({
      error: { code: 'MISSING_ARGUMENT', message: 'Missing required argument <agentId>' },
    });
  });

  it.each([
    ['wraps raw tool execution input in data before sending the request body', '{"location":"Berlin"}'],
    ['does not double-wrap explicit tool execution data input', '{"data":{"location":"Berlin"}}'],
  ] as const)('%s', async (_title, input) => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ temperature: 72 }));

    await executeDescriptor(API_COMMANDS.toolExecute, ['get-weather'], input, {
      url: 'https://example.com',
      header: [],
      pretty: false,
    });

    expect(fetchMock).toHaveBeenCalledWith('https://example.com/api/tools/get-weather/execute', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: expect.any(AbortSignal),
      body: JSON.stringify({ data: { location: 'Berlin' } }),
    });
  });

  it('splits non-GET JSON input into route-defined query params and request body', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 'thread-1', resourceId: 'user-1' }));

    await executeDescriptor(
      API_COMMANDS.threadCreate,
      [],
      '{"agentId":"weather-agent","resourceId":"user-1","threadId":"thread-1","title":"Test thread"}',
      {
        url: 'https://example.com',
        header: [],
        pretty: false,
      },
    );

    expect(fetchMock).toHaveBeenCalledWith('https://example.com/api/memory/threads?agentId=weather-agent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: expect.any(AbortSignal),
      body: JSON.stringify({ resourceId: 'user-1', threadId: 'thread-1', title: 'Test thread' }),
    });
  });

  it('lists lightweight traces by default and full traces with --verbose', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          spans: [{ traceId: 'trace-1', spanId: 'span-1', name: 'agent' }],
          pagination: { total: 1, page: 0, perPage: 1, hasMore: false },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          spans: [{ traceId: 'trace-1', spanId: 'span-1', input: { value: 'hello' } }],
          pagination: { total: 1, page: 0, perPage: 1, hasMore: false },
        }),
      );

    await executeDescriptor(API_COMMANDS.traceList, [], '{"page":0,"perPage":1}', {
      url: 'https://observability.mastra.ai',
      header: ['Authorization: Bearer token', 'X-Mastra-Project-Id: project-1'],
      pretty: false,
    });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://observability.mastra.ai/api/observability/traces/light?page=0&perPage=1',
      {
        method: 'GET',
        headers: { Authorization: 'Bearer token', 'X-Mastra-Project-Id': 'project-1' },
        signal: expect.any(AbortSignal),
      },
    );
    expect(JSON.parse(stdout)).toEqual({
      data: [{ traceId: 'trace-1', spanId: 'span-1', name: 'agent' }],
      page: { total: 1, page: 0, perPage: 1, hasMore: false },
    });

    stdout = '';

    await executeDescriptor(API_COMMANDS.traceList, [], '{"page":0,"perPage":1}', {
      url: 'https://observability.mastra.ai',
      header: ['Authorization: Bearer token', 'X-Mastra-Project-Id: project-1'],
      pretty: false,
      verbose: true,
    });

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://observability.mastra.ai/api/observability/traces?page=0&perPage=1',
      {
        method: 'GET',
        headers: { Authorization: 'Bearer token', 'X-Mastra-Project-Id': 'project-1' },
        signal: expect.any(AbortSignal),
      },
    );
    expect(JSON.parse(stdout)).toEqual({
      data: [{ traceId: 'trace-1', spanId: 'span-1', input: { value: 'hello' } }],
      page: { total: 1, page: 0, perPage: 1, hasMore: false },
    });
  });

  it('falls back to the verbose trace list when the lightweight route is missing on the server', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Not found' }, { status: 404 })).mockResolvedValueOnce(
      jsonResponse({
        spans: [{ traceId: 'trace-1', spanId: 'span-1', input: { value: 'hello' } }],
        pagination: { total: 1, page: 0, perPage: 1, hasMore: false },
      }),
    );

    await executeDescriptor(API_COMMANDS.traceList, [], '{"page":0,"perPage":1}', {
      url: 'https://observability.mastra.ai',
      header: ['Authorization: Bearer token', 'X-Mastra-Project-Id: project-1'],
      pretty: false,
    });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://observability.mastra.ai/api/observability/traces/light?page=0&perPage=1',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://observability.mastra.ai/api/observability/traces?page=0&perPage=1',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(JSON.parse(stdout)).toEqual({
      data: [{ traceId: 'trace-1', spanId: 'span-1', input: { value: 'hello' } }],
      page: { total: 1, page: 0, perPage: 1, hasMore: false },
    });
  });

  it('queries traces with a JSON body and preserves cursor pagination', async () => {
    const input = {
      timeRange: {
        from: '2026-08-01T00:00:00.000Z',
        to: '2026-08-08T00:00:00.000Z',
      },
      where: {
        spans: {
          some: {
            op: 'and',
            args: [
              { op: 'eq', left: { path: 'spanType' }, right: { literal: 'tool_call' } },
              { op: 'exists', path: 'error' },
            ],
          },
        },
      },
      page: { limit: 25, after: 'previous-cursor' },
    };
    const response = {
      traces: [
        {
          traceId: 'trace-1',
          rootSpanId: 'span-1',
          threadId: 'thread-1',
          resourceId: 'resource-1',
          startedAt: '2026-08-02T00:00:00.000Z',
          endedAt: '2026-08-02T00:00:01.000Z',
          entityName: 'weather-agent',
          entityType: 'agent',
          environment: 'production',
          status: 'error',
        },
      ],
      page: { next: 'next-cursor' },
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(response));

    await executeDescriptor(API_COMMANDS.traceQuery, [], JSON.stringify(input), {
      url: 'https://observability.mastra.ai',
      header: ['Authorization: Bearer token', 'X-Mastra-Project-Id: project-1'],
      pretty: false,
    });

    expect(fetchMock).toHaveBeenCalledWith('https://observability.mastra.ai/api/observability/traces/query', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token',
        'X-Mastra-Project-Id': 'project-1',
        'content-type': 'application/json',
      },
      signal: expect.any(AbortSignal),
      body: JSON.stringify(input),
    });
    expect(JSON.parse(stdout)).toEqual({ data: response });
  });

  it.each([
    [
      { pagination: { page: 0, perPage: 25 } },
      { pagination: { total: 0, page: 0, perPage: 25, hasMore: false }, deltaCursor: 'bootstrap' },
    ],
    [
      { mode: 'delta', after: 'bootstrap', limit: 25 },
      { delta: { limit: 25, hasMore: true }, deltaCursor: 'continuation' },
    ],
  ])('preserves numbered-to-delta query inputs and polling metadata', async (paginationInput, metadata) => {
    const input = {
      timeRange: { from: '2026-08-01T00:00:00.000Z', to: '2026-08-08T00:00:00.000Z' },
      ...paginationInput,
    };
    const response = { traces: [], ...metadata };
    fetchMock.mockResolvedValueOnce(jsonResponse(response));
    await executeDescriptor(API_COMMANDS.traceQuery, [], JSON.stringify(input), {
      url: 'https://observability.mastra.ai',
      header: ['Authorization: Bearer token', 'X-Mastra-Project-Id: project-1'],
      pretty: false,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://observability.mastra.ai/api/observability/traces/query',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify(input),
      }),
    );
    expect(JSON.parse(stdout)).toEqual({ data: response });
  });

  it('posts trace aggregate requests and preserves rows and truncation', async () => {
    const input = {
      timeRange: { from: '2026-08-01T00:00:00.000Z', to: '2026-08-08T00:00:00.000Z' },
      groupBy: ['entityName'],
      interval: '1d',
      measures: ['count', 'errorRate', 'cost.sum'],
      orderBy: { field: 'count', direction: 'desc' },
      limit: 1,
    };
    const response = {
      rows: [
        {
          dimensions: { entityName: 'weather-agent' },
          bucket: '2026-08-01T00:00:00.000Z',
          measures: { count: 42, errorRate: 0.05, 'cost.sum': 1.25 },
          cost: { coverage: 1, unit: 'usd' },
        },
      ],
      truncated: true,
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(response));

    await executeDescriptor(API_COMMANDS.traceAggregate, [], JSON.stringify(input), {
      url: 'https://observability.mastra.ai',
      header: ['Authorization: Bearer token', 'X-Mastra-Project-Id: project-1'],
      pretty: false,
    });

    expect(fetchMock).toHaveBeenCalledWith('https://observability.mastra.ai/api/observability/traces/aggregate', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token',
        'X-Mastra-Project-Id': 'project-1',
        'content-type': 'application/json',
      },
      signal: expect.any(AbortSignal),
      body: JSON.stringify(input),
    });
    expect(JSON.parse(stdout)).toEqual({ data: response });
    expect(stderr).toBe('');
    expect(process.exitCode).toBeUndefined();
  });

  it('prints trace aggregate capability errors as HTTP errors with the server body', async () => {
    const body = {
      code: 'TRACE_AGGREGATE_UNSUPPORTED',
      message: 'Trace aggregation is not supported by the configured observability store',
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(body, { status: 501 }));

    await executeDescriptor(
      API_COMMANDS.traceAggregate,
      [],
      '{"timeRange":{"from":"2026-08-01T00:00:00.000Z","to":"2026-08-08T00:00:00.000Z"},"measures":["count"]}',
      {
        url: 'https://observability.mastra.ai',
        header: ['Authorization: Bearer token', 'X-Mastra-Project-Id: project-1'],
        pretty: false,
      },
    );

    expect(stdout).toBe('');
    expect(JSON.parse(stderr)).toEqual({
      error: { code: 'HTTP_ERROR', message: 'Request failed with status 501', details: { status: 501, body } },
    });
    expect(process.exitCode).toBe(1);
  });

  it('queries spans with a JSON body and preserves cursor pagination', async () => {
    const input = {
      timeRange: { from: '2026-08-01T00:00:00.000Z', to: '2026-08-02T00:00:00.000Z' },
      where: {
        op: 'and',
        args: [
          { op: 'eq', left: { path: 'spanType' }, right: { literal: 'tool_call' } },
          { op: 'eq', left: { path: 'status' }, right: { literal: 'error' } },
        ],
      },
      orderBy: [{ field: 'startedAt', direction: 'desc' }],
      page: { limit: 25, after: 'previous-cursor' },
    };
    const response = {
      spans: [
        {
          traceId: 'trace-1',
          spanId: 'span-2',
          parentSpanId: 'span-1',
          name: "tool: 'get-weather'",
          spanType: 'tool_call',
          status: 'error',
          startedAt: '2026-08-01T12:00:00.000Z',
          endedAt: '2026-08-01T12:00:01.000Z',
          durationMs: 1000,
          entityType: 'tool',
          entityId: 'get-weather',
          entityName: 'get-weather',
          rootEntityName: 'weather-agent',
          model: null,
          provider: null,
          inputPreview: { text: '{"city":"Paris"}', truncated: false },
          outputPreview: null,
          errorPreview: { text: 'Upstream timeout', truncated: false },
        },
      ],
      page: { next: 'next-cursor' },
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(response));

    await executeDescriptor(API_COMMANDS.spanQuery, [], JSON.stringify(input), {
      url: 'https://observability.mastra.ai',
      header: ['Authorization: Bearer token', 'X-Mastra-Project-Id: project-1'],
      pretty: false,
    });

    expect(fetchMock).toHaveBeenCalledWith('https://observability.mastra.ai/api/observability/spans/query', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token',
        'X-Mastra-Project-Id': 'project-1',
        'content-type': 'application/json',
      },
      signal: expect.any(AbortSignal),
      body: JSON.stringify(input),
    });
    expect(JSON.parse(stdout)).toEqual({ data: response });
    expect(stderr).toBe('');
    expect(process.exitCode).toBeUndefined();
  });

  it.each([
    [
      501,
      {
        code: 'SPAN_QUERY_UNSUPPORTED',
        message: 'Span queries are not supported by the configured observability store',
      },
    ],
    [
      422,
      {
        code: 'TRACE_QUERY_INVALID',
        message: 'The span query is invalid',
        issues: [
          {
            code: 'field_not_allowed',
            path: ['where'],
            message: 'Filtering by threadId requires an updated storage adapter with span query context-field support.',
          },
        ],
      },
    ],
  ])('prints span query capability errors (%i) as HTTP errors with the server body', async (status, body) => {
    fetchMock.mockResolvedValueOnce(jsonResponse(body, { status }));

    await executeDescriptor(
      API_COMMANDS.spanQuery,
      [],
      '{"timeRange":{"from":"2026-08-01T00:00:00.000Z","to":"2026-08-02T00:00:00.000Z"},"where":{"op":"eq","left":{"path":"threadId"},"right":{"literal":"thread-1"}}}',
      {
        url: 'https://observability.mastra.ai',
        header: ['Authorization: Bearer token', 'X-Mastra-Project-Id: project-1'],
        pretty: false,
      },
    );

    expect(stdout).toBe('');
    expect(JSON.parse(stderr)).toEqual({
      error: { code: 'HTTP_ERROR', message: `Request failed with status ${status}`, details: { status, body } },
    });
    expect(process.exitCode).toBe(1);
  });

  it('posts span aggregate requests and preserves rows and truncation', async () => {
    const input = {
      timeRange: { from: '2026-08-01T00:00:00.000Z', to: '2026-08-08T00:00:00.000Z' },
      where: { op: 'eq', left: { path: 'spanType' }, right: { literal: 'tool_call' } },
      groupBy: ['entityName'],
      measures: ['count', 'errorRate', 'duration.p95'],
      orderBy: { field: 'errorRate', direction: 'desc' },
      limit: 1,
    };
    const response = {
      rows: [
        {
          dimensions: { entityName: 'get-weather' },
          measures: { count: 120, errorRate: 0.1, 'duration.p95': 850 },
        },
      ],
      truncated: true,
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(response));

    await executeDescriptor(API_COMMANDS.spanAggregate, [], JSON.stringify(input), {
      url: 'https://observability.mastra.ai',
      header: ['Authorization: Bearer token', 'X-Mastra-Project-Id: project-1'],
      pretty: false,
    });

    expect(fetchMock).toHaveBeenCalledWith('https://observability.mastra.ai/api/observability/spans/aggregate', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token',
        'X-Mastra-Project-Id': 'project-1',
        'content-type': 'application/json',
      },
      signal: expect.any(AbortSignal),
      body: JSON.stringify(input),
    });
    expect(JSON.parse(stdout)).toEqual({ data: response });
    expect(stderr).toBe('');
    expect(process.exitCode).toBeUndefined();
  });

  it('prints span aggregate capability errors as HTTP errors with the server body', async () => {
    const body = {
      code: 'SPAN_AGGREGATE_UNSUPPORTED',
      message: 'Span aggregation is not supported by the configured observability store',
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(body, { status: 501 }));

    await executeDescriptor(
      API_COMMANDS.spanAggregate,
      [],
      '{"timeRange":{"from":"2026-08-01T00:00:00.000Z","to":"2026-08-08T00:00:00.000Z"},"measures":["count"]}',
      {
        url: 'https://observability.mastra.ai',
        header: ['Authorization: Bearer token', 'X-Mastra-Project-Id: project-1'],
        pretty: false,
      },
    );

    expect(stdout).toBe('');
    expect(JSON.parse(stderr)).toEqual({
      error: { code: 'HTTP_ERROR', message: 'Request failed with status 501', details: { status: 501, body } },
    });
    expect(process.exitCode).toBe(1);
  });

  it('gets lightweight trace details by default, full trace details with --verbose, and a specific trace span', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ traceId: 'trace-1', spans: [{ traceId: 'trace-1', spanId: 'span-1', name: 'agent' }] }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          traceId: 'trace-1',
          spans: [{ traceId: 'trace-1', spanId: 'span-1', input: { value: 'hello' } }],
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ traceId: 'trace-1', spanId: 'span-2', input: { value: 'hello' } }));

    await executeDescriptor(API_COMMANDS.traceGet, ['trace-1'], undefined, {
      url: 'https://observability.mastra.ai',
      header: ['Authorization: Bearer token', 'X-Mastra-Project-Id: project-1'],
      pretty: false,
    });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://observability.mastra.ai/api/observability/traces/trace-1/light',
      {
        method: 'GET',
        headers: { Authorization: 'Bearer token', 'X-Mastra-Project-Id': 'project-1' },
        signal: expect.any(AbortSignal),
      },
    );
    expect(JSON.parse(stdout)).toEqual({
      data: { traceId: 'trace-1', spans: [{ traceId: 'trace-1', spanId: 'span-1', name: 'agent' }] },
    });

    stdout = '';

    await executeDescriptor(API_COMMANDS.traceGet, ['trace-1'], undefined, {
      url: 'https://observability.mastra.ai',
      header: ['Authorization: Bearer token', 'X-Mastra-Project-Id: project-1'],
      pretty: false,
      verbose: true,
    });

    expect(fetchMock).toHaveBeenNthCalledWith(2, 'https://observability.mastra.ai/api/observability/traces/trace-1', {
      method: 'GET',
      headers: { Authorization: 'Bearer token', 'X-Mastra-Project-Id': 'project-1' },
      signal: expect.any(AbortSignal),
    });
    expect(JSON.parse(stdout)).toEqual({
      data: { traceId: 'trace-1', spans: [{ traceId: 'trace-1', spanId: 'span-1', input: { value: 'hello' } }] },
    });

    stdout = '';

    await executeDescriptor(API_COMMANDS.traceSpan, ['trace-1', 'span-2'], undefined, {
      url: 'https://observability.mastra.ai',
      header: ['Authorization: Bearer token', 'X-Mastra-Project-Id: project-1'],
      pretty: false,
    });

    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      'https://observability.mastra.ai/api/observability/traces/trace-1/spans/span-2',
      {
        method: 'GET',
        headers: { Authorization: 'Bearer token', 'X-Mastra-Project-Id': 'project-1' },
        signal: expect.any(AbortSignal),
      },
    );
    expect(JSON.parse(stdout)).toEqual({ data: { traceId: 'trace-1', spanId: 'span-2', input: { value: 'hello' } } });
  });

  it('queries metric aggregates and discovery endpoints', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ value: 123 }))
      .mockResolvedValueOnce(jsonResponse({ series: [{ timestamp: '2026-05-13T00:00:00Z', value: 42 }] }))
      .mockResolvedValueOnce(jsonResponse({ names: ['latency_ms'] }));

    await executeDescriptor(API_COMMANDS.metricAggregate, [], '{"name":"latency_ms","aggregation":"avg"}', {
      url: 'https://observability.mastra.ai',
      header: ['Authorization: Bearer token', 'X-Mastra-Project-Id: project-1'],
      pretty: false,
    });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://observability.mastra.ai/api/observability/metrics/aggregate',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token',
          'X-Mastra-Project-Id': 'project-1',
          'content-type': 'application/json',
        },
        signal: expect.any(AbortSignal),
        body: JSON.stringify({ name: 'latency_ms', aggregation: 'avg' }),
      },
    );
    expect(JSON.parse(stdout)).toEqual({ data: { value: 123 } });

    stdout = '';

    await executeDescriptor(
      API_COMMANDS.metricTimeseries,
      [],
      '{"name":"latency_ms","aggregation":"avg","interval":"1h"}',
      {
        url: 'https://observability.mastra.ai',
        header: ['Authorization: Bearer token', 'X-Mastra-Project-Id: project-1'],
        pretty: false,
      },
    );

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://observability.mastra.ai/api/observability/metrics/timeseries',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token',
          'X-Mastra-Project-Id': 'project-1',
          'content-type': 'application/json',
        },
        signal: expect.any(AbortSignal),
        body: JSON.stringify({ name: 'latency_ms', aggregation: 'avg', interval: '1h' }),
      },
    );
    expect(JSON.parse(stdout)).toEqual({
      data: [{ timestamp: '2026-05-13T00:00:00Z', value: 42 }],
      page: { total: 1, page: 0, perPage: 1, hasMore: false },
    });

    stdout = '';

    await executeDescriptor(API_COMMANDS.metricNames, [], '{"prefix":"lat","limit":10}', {
      url: 'https://observability.mastra.ai',
      header: ['Authorization: Bearer token', 'X-Mastra-Project-Id: project-1'],
      pretty: false,
    });

    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      'https://observability.mastra.ai/api/observability/discovery/metric-names?prefix=lat&limit=10',
      {
        method: 'GET',
        headers: { Authorization: 'Bearer token', 'X-Mastra-Project-Id': 'project-1' },
        signal: expect.any(AbortSignal),
      },
    );
    expect(JSON.parse(stdout)).toEqual({
      data: ['latency_ms'],
      page: { total: 1, page: 0, perPage: 1, hasMore: false },
    });
  });

  it('encodes DELETE JSON input as query params when the route has no body schema', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ result: 'Thread deleted' }));

    await executeDescriptor(
      API_COMMANDS.threadDelete,
      ['thread-1'],
      '{"agentId":"weather-agent","resourceId":"user-1"}',
      {
        url: 'https://example.com',
        header: [],
        pretty: false,
      },
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.com/api/memory/threads/thread-1?agentId=weather-agent&resourceId=user-1',
      {
        method: 'DELETE',
        headers: {},
        signal: expect.any(AbortSignal),
      },
    );
  });

  it('encodes GET input with page/perPage query params', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ scores: [], pagination: { total: 125, page: 2, perPage: 50, hasMore: true } }),
    );

    await executeDescriptor(
      API_COMMANDS.scoreList,
      [],
      '{"runId":"run-1","page":2,"perPage":50,"filters":{"a":true}}',
      {
        url: 'https://example.com',
        header: [],
        pretty: false,
      },
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.com/api/observability/scores?runId=run-1&page=2&perPage=50&filters=%7B%22a%22%3Atrue%7D',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(JSON.parse(stdout)).toEqual({ data: [], page: { total: 125, page: 2, perPage: 50, hasMore: true } });
  });

  it('prints invalid JSON errors to stderr only', async () => {
    await executeDescriptor(API_COMMANDS.toolExecute, ['weather'], '{bad', {
      url: 'https://example.com',
      header: [],
      pretty: false,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(stdout).toBe('');
    expect(JSON.parse(stderr)).toMatchObject({ error: { code: 'INVALID_JSON' } });
    expect(process.exitCode).toBe(1);
  });

  it('passes workflow run resume runId as query and keeps JSON body', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ runId: 'run-1', status: 'running' }));

    await executeDescriptor(API_COMMANDS.workflowRunResume, ['workflow-1', 'run-1'], '{"resumeData":{"ok":true}}', {
      url: 'https://example.com',
      header: [],
      pretty: false,
    });

    expect(fetchMock).toHaveBeenCalledWith('https://example.com/api/workflows/workflow-1/resume-async?runId=run-1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: expect.any(AbortSignal),
      body: JSON.stringify({ resumeData: { ok: true } }),
    });
  });

  it('uses longer default timeout for workflow execution unless overridden', async () => {
    fetchMock.mockRejectedValueOnce(Object.assign(new Error('aborted'), { name: 'AbortError' }));

    await executeDescriptor(API_COMMANDS.workflowRunStart, ['workflow-1'], '{"inputData":{"city":"seoul"}}', {
      url: 'https://example.com',
      header: [],
      pretty: false,
    });

    expect(JSON.parse(stderr)).toMatchObject({
      error: { code: 'REQUEST_TIMEOUT', message: 'Request timed out after 120000ms', details: { timeoutMs: 120_000 } },
    });

    fetchMock.mockRejectedValueOnce(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    stdout = '';
    stderr = '';
    process.exitCode = undefined;

    await executeDescriptor(API_COMMANDS.workflowRunStart, ['workflow-1'], '{"inputData":{"city":"seoul"}}', {
      url: 'https://example.com',
      header: [],
      timeout: '5000',
      pretty: false,
    });

    expect(JSON.parse(stderr)).toMatchObject({
      error: { code: 'REQUEST_TIMEOUT', message: 'Request timed out after 5000ms', details: { timeoutMs: 5_000 } },
    });
  });

  it('queries learning entities and wraps the entities list', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        entities: [{ entityId: 'my-agent', entityType: 'agent', availableSignals: ['goal', 'outcome'] }],
      }),
    );

    await executeDescriptor(API_COMMANDS.learningEntities, [], '{"entityType":"agent"}', {
      url: 'https://example.com',
      header: [],
      pretty: false,
    });

    expect(fetchMock).toHaveBeenCalledWith('https://example.com/api/learning/entities?entityType=agent', {
      method: 'GET',
      headers: {},
      signal: expect.any(AbortSignal),
    });
    expect(JSON.parse(stdout)).toEqual({
      data: [{ entityId: 'my-agent', entityType: 'agent', availableSignals: ['goal', 'outcome'] }],
      page: { total: 1, page: 0, perPage: 1, hasMore: false },
    });
    expect(process.exitCode).toBeUndefined();
  });

  it('sends learning theme requests with entity and theme positionals as path params', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ snapshot: { snapshotId: 'snap' }, theme: { themeId: '42' } }));

    await executeDescriptor(
      API_COMMANDS.learningThemeGet,
      ['my-agent', '42'],
      '{"entityType":"agent","signalName":"goal","snapshotId":"snap"}',
      { url: 'https://example.com', header: [], pretty: false },
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.com/api/learning/entities/my-agent/themes/42?entityType=agent&signalName=goal&snapshotId=snap',
      { method: 'GET', headers: {}, signal: expect.any(AbortSignal) },
    );
    expect(JSON.parse(stdout)).toEqual({
      data: { snapshot: { snapshotId: 'snap' }, theme: { themeId: '42' } },
    });
    expect(process.exitCode).toBeUndefined();
  });

  it('returns local schemas for learning commands without fetching a manifest', async () => {
    const program = new Command();
    program.exitOverride();
    registerApiCommand(program);

    await program.parseAsync([
      'node',
      'mastra',
      'api',
      '--url',
      'https://example.com',
      'learning',
      'snapshots',
      '--schema',
    ]);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(stdout)).toMatchObject({
      command: 'mastra api learning snapshots <entityId> <input>',
      method: 'GET',
      path: '/learning/entities/:entityId/theme-snapshots',
      positionals: [{ name: 'entityId', required: true }],
      input: {
        required: true,
        source: 'query',
        schema: { type: 'object', required: ['entityType', 'signalNames'] },
      },
    });
    expect(stderr).toBe('');
    expect(process.exitCode).toBeUndefined();
  });

  it('allows schema discovery commands without identity positionals', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        routes: [
          {
            method: 'POST',
            path: '/agents/:agentId/generate',
            pathParamSchema: { type: 'object', properties: { agentId: { type: 'string' } } },
            bodySchema: { type: 'object', properties: { messages: { type: 'array' } } },
          },
        ],
      }),
    );

    const program = new Command();
    program.exitOverride();
    registerApiCommand(program);

    await program.parseAsync(['node', 'mastra', 'api', '--url', 'https://example.com', 'agent', 'run', '--schema']);

    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.com/api/system/api-schema',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(JSON.parse(stdout)).toMatchObject({
      command: 'mastra api agent run <agentId> <input>',
      method: 'POST',
      path: '/agents/:agentId/generate',
      positionals: [{ name: 'agentId', required: true, schema: { type: 'string' } }],
      input: {
        required: true,
        source: 'body',
        schema: { type: 'object', properties: { messages: { type: 'array' } } },
      },
    });
    expect(stderr).toBe('');
    expect(process.exitCode).toBeUndefined();
  });
});

function jsonResponse(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}
