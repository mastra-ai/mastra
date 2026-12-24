import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../../agent';
import { setRunAgentScopes } from '../../agent/scopes';
import { MockMemory } from '../../memory/mock';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { makeCoreTool } from '../../utils';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';

const memory = knowledgeMemoryScopes();
const scopes = {
  ...memory,
  'org:$orgId': {
    ...memory['org:$orgId'],
    access: [{ principal: 'self' as const, role: 'owner' as const }],
    pages: [{ key: 'policies', name: 'Policies' }],
  },
  'team:$teamId': { access: [{ principal: 'org:acme' as const, role: 'owner' as const }] },
};
const propertySchemas = { deploys: { types: { deploy: { label: 'Deploy' } } } };
const SECRET = 'private-text';

type Options = { bulk?: boolean; versions?: boolean; maxTokens?: number; agentId?: string | null };
type Call = (tool: string, input: Record<string, unknown>) => Promise<any>;

async function setup({ bulk, versions, maxTokens, agentId = 'a' }: Options = {}) {
  const storage = new InMemoryStore();
  const open = (schemas: boolean): Call => {
    const knowledge = new Knowledge({
      storage,
      scopes,
      tools: { read: maxTokens ? { maxTokens } : true, write: bulk ? { allowBulkEdits: true } : true },
      ...(schemas ? { propertySchemas } : {}),
    });
    const tools = knowledge.createTools(versions ? { requireExpectedVersion: true } : undefined);
    const requestContext = new RequestContext();
    setRunAgentScopes(requestContext, ['org:acme']);
    const context = { requestContext, agent: { ...(agentId ? { agentId } : {}), resourceId: 'u-1', threadId: 't-1' } };
    return async (tool, input) => tools[tool]!.execute!(input as never, context as never);
  };
  const seed = new Knowledge({ storage, scopes, propertySchemas });
  const write = async (path: string, name: string, body = 'one\ntwo\nthree') =>
    (await seed.upsertPage({ scope: 'org:acme', path, name, body })).page;
  await write('policies', 'Policies');
  const page = await write('page', 'Page', maxTokens ? `${SECRET} `.repeat(maxTokens * 4) : undefined);
  const child = await write('page/child', 'Child');
  const call = open(true);
  return { call, open, page, child, version: page.version };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** Rejects with the stable ID, whatever the wording, and keeps submitted text out of the logged form. */
async function expectId(promise: Promise<unknown>, id: string) {
  const error = await promise.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  expect(error).toMatchObject({ id: `KNOWLEDGE_${id}` });
  const logged = JSON.parse(JSON.stringify(error));
  expect(logged).toMatchObject({ code: `KNOWLEDGE_${id}`, message: `KNOWLEDGE_${id}`, details: {} });
  expect(JSON.stringify([error, String(error)])).not.toContain(SECRET);
}

const P = 'org:acme#page';
const create = (extra: Record<string, unknown>) => ({ op: 'write', scope: 'org:acme', name: SECRET, ...extra });
const long = 'x'.repeat(600);

const cases: Array<[what: string, id: string, tool: string, input: Record<string, unknown>, options?: Options]> = [
  [
    'an edit without the version read',
    'EXPECTED_VERSION_REQUIRED',
    'page',
    { op: 'write', page: P, body: SECRET },
    { versions: true },
  ],
  [
    'page facts outside a write',
    'PAGE_FACTS_NOT_WRITE',
    'page',
    { op: 'delete', page: P, properties: { note: SECRET } },
  ],
  ['a sequence on an edit', 'SEQUENCE_NOT_CREATE', 'page', { op: 'write', page: P, sequence: { orderBy: 'timeline' } }],
  [
    'withChildren outside a delete',
    'BULK_DELETE_NOT_DELETE',
    'page',
    { op: 'write', page: P, withChildren: true },
    { bulk: true },
  ],
  [
    'withChildren without a count',
    'BULK_DELETE_COUNT_REQUIRED',
    'page',
    { op: 'delete', page: P, withChildren: true },
    { bulk: true },
  ],
  [
    'a different subtree count',
    'BULK_DELETE_COUNT_MISMATCH',
    'page',
    { op: 'delete', page: P, withChildren: true, expectedPages: 9 },
    { bulk: true },
  ],
  [
    'occurredAt outside a write',
    'OCCURRED_AT_NOT_WRITE',
    'page',
    { op: 'delete', page: P, occurredAt: '2026-01-01T00:00:00Z' },
  ],
  ['clearing occurredAt on a create', 'OCCURRED_AT_CLEAR_ON_CREATE', 'page', create({ occurredAt: null })],
  ['a page date without a zone', 'DATE_INVALID', 'page', create({ occurredAt: SECRET })],
  ['a key with a slash', 'PAGE_KEY_INVALID', 'page', create({ key: `${SECRET}/x` })],
  ['a key with a vertical bar', 'PAGE_KEY_INVALID', 'page', create({ key: `${SECRET}|x` })],
  ['a bad leaf key on a path', 'PAGE_KEY_INVALID', 'page', create({ name: 'a/b', key: `${SECRET}#x` })],
  ['a path with an empty segment', 'PAGE_PATH_INVALID', 'page', create({ name: `${SECRET}//x` })],
  ['a path with an overlong key', 'PAGE_PATH_INVALID', 'page', create({ name: `${SECRET}/x`, key: long })],
  ['a path creating a vertical bar key', 'PAGE_PATH_INVALID', 'page', create({ name: `${SECRET}|a/b` })],
  ['a path that exists', 'PAGE_PATH_TAKEN', 'page', create({ name: 'page/child' })],
  [
    'an edit with another parent',
    'PAGE_EDIT_PLACEMENT',
    'page',
    { op: 'write', page: P, parent: 'team:x', body: SECRET },
  ],
  [
    'an edit naming another scope',
    'PAGE_EDIT_PLACEMENT',
    'page',
    { op: 'write', page: P, scope: 'team:x', body: SECRET },
  ],
  ['an edit with nothing to change', 'PAGE_EDIT_EMPTY', 'page', { op: 'write', page: P }],
  ['renaming a scope page', 'SCOPE_PAGE_BODY_ONLY', 'page', { op: 'write', page: 'org:acme', name: SECRET }],
  ['a create without a name', 'PAGE_CREATE_FIELDS_REQUIRED', 'page', { op: 'write', scope: 'org:acme' }],
  [
    'a create under a parent elsewhere',
    'PARENT_SCOPE_MISMATCH',
    'page',
    { op: 'write', scope: 'team:x', name: SECRET, parent: P },
  ],
  [
    'a move under a parent elsewhere',
    'PARENT_SCOPE_MISMATCH',
    'page',
    { op: 'move', page: P, scope: 'team:x', parent: 'org:acme#policies' },
  ],
  [
    'an unknown item schema',
    'PROPERTY_SCHEMA_UNKNOWN',
    'page',
    create({ sequence: { orderBy: 'timeline', itemSchema: 'builds' } }),
  ],
  ['a delete without a page', 'PAGE_REQUIRED', 'page', { op: 'delete' }],
  ['deleting a declared page', 'DECLARED_PAGE_FIXED', 'page', { op: 'delete', page: 'org:acme#policies' }],
  ['deleting a page with children', 'PAGE_HAS_CHILDREN', 'page', { op: 'delete', page: P }],
  ['the same delete with bulk edits on', 'PAGE_HAS_CHILDREN', 'page', { op: 'delete', page: P }, { bulk: true }],
  ['a move without a scope', 'PAGE_MOVE_SCOPE_REQUIRED', 'page', { op: 'move', page: P }],
  [
    'a move under its own child',
    'PAGE_MOVE_CYCLE',
    'page',
    { op: 'move', page: P, scope: 'org:acme', parent: 'org:acme#page/child' },
  ],
  ['a merge without a target', 'PAGE_MERGE_TARGET_REQUIRED', 'page', { op: 'merge', page: P }],
  ['a merge into its own child', 'PAGE_MERGE_CYCLE', 'page', { op: 'merge', page: P, into: 'org:acme#page/child' }],
  ['a note without text', 'NOTE_FIELDS_REQUIRED', 'note', { op: 'add', page: P }],
  ['a note date that is not a date', 'DATE_INVALID', 'note', { op: 'add', page: P, text: 'n', when: SECRET }],
  ['a removal without a note', 'NOTE_REQUIRED', 'note', { op: 'remove' }],
  ['an append without a sequence', 'SEQUENCE_TARGET_REQUIRED', 'sequence', { op: 'append', body: SECRET }],
  [
    'an append without an agent id',
    'SEQUENCE_AGENT_REQUIRED',
    'sequence',
    { op: 'append', in: P, body: SECRET },
    { agentId: null },
  ],
  ['an item edit without a version', 'SEQUENCE_ITEM_VERSION_REQUIRED', 'sequence', { op: 'edit', item: 'x@y' }],
  ['two positions', 'SEQUENCE_POSITION_CONFLICT', 'sequence', { op: 'append', in: P, position: 'a', after: 'x@y' }],
  [
    'an item date that does not exist',
    'DATE_INVALID',
    'sequence',
    { op: 'append', in: P, body: 'b', occurredAt: '2026-02-31T00:00:00Z' },
  ],
  [
    'a malformed item ref',
    'SEQUENCE_ITEM_REF_INVALID',
    'sequence',
    { op: 'edit', item: SECRET, version: 1, body: 'b' },
  ],
];

describe('Knowledge write tools refuse with a stable error ID', () => {
  it.each(cases)('%s: %s', async (_what, id, tool, input, options) => {
    const { call } = await setup(options);
    await expectId(call(`knowledge_${tool}`, input), id);
  });

  const range = (start: object, end: object) => ({ range: { start, end }, body: SECRET });
  const edits: Array<[string, string, (s: Setup) => Record<string, unknown>, Options?]> = [
    [
      'a range without a body',
      'RANGE_BODY_REQUIRED',
      s => ({ ...range({ line: 1 }, { line: 1 }), body: undefined, name: 'n', expectedVersion: s.version }),
    ],
    ['a range without a version', 'RANGE_VERSION_REQUIRED', () => range({ line: 1 }, { line: 1 })],
    [
      'a line outside the body',
      'RANGE_INVALID',
      s => ({ ...range({ line: 99 }, { line: 99 }), expectedVersion: s.version }),
    ],
    [
      'a column outside the line',
      'RANGE_INVALID',
      s => ({ ...range({ line: 1, col: 99 }, { line: 1 }), expectedVersion: s.version }),
    ],
    ['a reversed range', 'RANGE_INVALID', s => ({ ...range({ line: 3 }, { line: 1 }), expectedVersion: s.version })],
    [
      'read line numbers in the body',
      'BODY_LINE_NUMBERS',
      s => ({ body: '1│one\n2│two\n3│three', expectedVersion: s.version }),
    ],
    [
      'a whole write over a body too long to read',
      'BODY_REPLACE_TOO_LARGE',
      s => ({ body: 'b', expectedVersion: s.version }),
      { maxTokens: 200 },
    ],
  ];
  it.each(edits)('%s: %s', async (_what, id, input, options) => {
    const s = await setup(options);
    await expectId(s.call('knowledge_page', { op: 'write', page: P, ...input(s) }), id);
  });

  it('a range wider than one read: RANGE_INVALID', async () => {
    const { open } = await setup({ maxTokens: 200 });
    const call = open(true);
    const body = Array.from({ length: 900 }, (_, i) => `line ${i} of the page`).join('\n');
    const { page } = await call('knowledge_page', create({ name: 'Wide', key: 'wide', body }));
    await expectId(
      call('knowledge_page', {
        op: 'write',
        page: page.id,
        expectedVersion: page.version,
        ...range({ line: 1 }, { line: 900 }),
      }),
      'RANGE_INVALID',
    );
  });

  it('an item from another sequence: SEQUENCE_ITEM_ELSEWHERE', async () => {
    const { call } = await setup();
    for (const key of ['s1', 's2'])
      await call('knowledge_page', create({ name: key, key, sequence: { orderBy: 'position' } }));
    const { item } = await call('knowledge_sequence', { op: 'append', in: 'org:acme#s1', body: 'one' });
    await expectId(
      call('knowledge_sequence', { op: 'append', in: 'org:acme#s2', body: SECRET, after: item.ref }),
      'SEQUENCE_ITEM_ELSEWHERE',
    );
  });

  it('an item schema removed from config: SEQUENCE_SCHEMA_MISSING', async () => {
    const { call, open } = await setup();
    await call(
      'knowledge_page',
      create({ name: 'Log', key: 'log', sequence: { orderBy: 'timeline', itemSchema: 'deploys' } }),
    );
    await expectId(
      open(false)('knowledge_sequence', { op: 'append', in: 'org:acme#log', body: SECRET }),
      'SEQUENCE_SCHEMA_MISSING',
    );
  });

  it('a restamp without scopes: NOTE_STAMP_REQUIRED', async () => {
    const { call } = await setup();
    const { note } = await call('knowledge_note', { op: 'add', page: P, text: SECRET });
    await expectId(call('knowledge_note', { op: 'restamp', note: note.id }), 'NOTE_STAMP_REQUIRED');
  });
});

describe('refused host page writes carry a stable ID', () => {
  async function host() {
    const knowledge = new Knowledge({ storage: new InMemoryStore(), scopes });
    await knowledge.upsertPage({ scope: 'org:acme', path: 'policies', name: 'Policies' });
    const { page } = await knowledge.upsertPage({ scope: 'org:acme', path: 'page', name: SECRET });
    const move = { scope: 'org:acme', path: 'page', parent: 'policies' };
    return { knowledge, move, expected: { id: page.id, version: page.version } };
  }

  it('strictness on a page: PAGE_STRICT_NOT_ALLOWED', async () => {
    const { knowledge } = await host();
    const input = { scope: 'org:acme', path: 'page', name: SECRET, strict: true };
    await expectId(knowledge.upsertPage(input as never), 'PAGE_STRICT_NOT_ALLOWED');
  });

  it('a position without the page read: PAGE_POSITION_EXPECTED_REQUIRED', async () => {
    const { knowledge, move } = await host();
    await expectId(knowledge.movePage({ ...move, position: 'a' }), 'PAGE_POSITION_EXPECTED_REQUIRED');
  });

  it('a position that is not text: PAGE_POSITION_INVALID', async () => {
    const { knowledge, move, expected } = await host();
    await expectId(knowledge.movePage({ ...move, expected, position: 1 as never }), 'PAGE_POSITION_INVALID');
  });

  it('a position outside a position sequence: PAGE_POSITION_NOT_SEQUENCE', async () => {
    const { knowledge, move, expected } = await host();
    await expectId(knowledge.movePage({ ...move, expected, position: 'a' }), 'PAGE_POSITION_NOT_SEQUENCE');
  });
});

describe('the caller still reads why a write was refused', () => {
  const sentence = `"page/${SECRET}" already exists at that path`;
  const taken = { op: 'write', scope: 'org:acme', name: `page/${SECRET}` };
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

  it.each(['generate', 'stream'] as const)('the model gets the full sentence through %s', async method => {
    const prompts: string[] = [];
    const next = (prompt: unknown) => {
      prompts.push(JSON.stringify(prompt));
      return prompts.length === 1;
    };
    const call = {
      type: 'tool-call' as const,
      toolCallId: 'c1',
      toolName: 'knowledge_page',
      input: JSON.stringify(taken),
    };
    const storage = new InMemoryStore();
    const knowledge = new Knowledge({ storage, scopes, tools: true });
    await knowledge.upsertPage({ scope: 'org:acme', path: 'page', name: 'Page' });
    await knowledge.upsertPage({ scope: 'org:acme', path: `page/${SECRET}`, name: SECRET });
    const agent = new Agent({
      id: 'a',
      name: 'a',
      instructions: 'Write pages.',
      memory: new MockMemory(),
      knowledge,
      scopes: ['org:acme'],
      model: new MockLanguageModelV2({
        doGenerate: async ({ prompt }) => {
          const first = next(prompt);
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: first ? ('tool-calls' as const) : ('stop' as const),
            usage,
            content: [first ? call : { type: 'text' as const, text: 'Done.' }],
            warnings: [],
          };
        },
        doStream: async ({ prompt }) => {
          const first = next(prompt);
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              ...(first
                ? [call]
                : [
                    { type: 'text-start' as const, id: 't' },
                    { type: 'text-delta' as const, id: 't', delta: 'Done.' },
                    { type: 'text-end' as const, id: 't' },
                  ]),
              { type: 'finish', finishReason: first ? 'tool-calls' : 'stop', usage },
            ]),
          };
        },
      }),
    });
    const options = { maxSteps: 2, memory: { thread: 't-1', resource: 'u-1' } };
    if (method === 'generate') await agent.generate('Go', options);
    else await (await agent.stream('Go', options)).consumeStream();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain(JSON.stringify(sentence).slice(1, -1));
  });

  it('a tool server reads the sentence from the error JSON, while the tracked error holds only the ID', async () => {
    const storage = new InMemoryStore();
    const knowledge = new Knowledge({ storage, scopes, tools: true });
    await knowledge.upsertPage({ scope: 'org:acme', path: 'page', name: 'Page' });
    await knowledge.upsertPage({ scope: 'org:acme', path: `page/${SECRET}`, name: SECRET });
    const requestContext = new RequestContext();
    setRunAgentScopes(requestContext, ['org:acme']);
    const trackException = vi.fn();
    const logger = { trackException, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const tool = makeCoreTool(
      knowledge.createTools().knowledge_page as never,
      {
        name: 'knowledge_page',
        requestContext,
        logger: logger as never,
        agentId: 'a',
        threadId: 't-1',
        resourceId: 'u-1',
      } as never,
    );
    const error = await tool.execute!(taken, { toolCallId: 'c1', messages: [] } as never).then(
      () => undefined,
      (cause: any) => cause,
    );
    expect(JSON.parse(JSON.stringify(error.toJSON())).message).toContain(sentence);

    expect(trackException).toHaveBeenCalledTimes(1);
    const tracked = trackException.mock.calls[0]![0];
    expect(tracked.message).toContain('KNOWLEDGE_PAGE_PATH_TAKEN');
    expect([tracked.message, tracked.stack, tracked.cause, JSON.stringify(tracked)].join()).not.toContain(SECRET);
  });
});
