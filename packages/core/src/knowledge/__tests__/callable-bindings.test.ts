import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryStore } from '../../storage/mock';
import type { KnowledgeActionContext } from '../index';
import {
  readKnowledgePage,
  listKnowledgeTreeChildren,
  searchKnowledgeExplorerPages,
  Knowledge,
  KnowledgeImporter,
  knowledgeMemoryScopes,
} from '../index';

import { readSemanticPageHit } from '../search';
import { pageDigest } from '../semantic';

const scope = 'org:acme';
function setup(reverse = false, inputSchema: z.ZodType = z.object({ text: z.string() })) {
  const execute = vi.fn(async () => 'done');
  const instances = ['mail', 'chat'].map(id => {
    class Source extends KnowledgeImporter({ id, label: id }) {
      readonly actions = {
        reply: {
          description: `Reply via ${id}`,
          inputSchema,
          outputSchema: z.string(),
          revision: 'v1',
          timeoutMs: 2000,
          execute,
        },
      };
      async import() {}
    }
    return new Source({ id: `${id}-local`, target: `${scope}#thread` });
  });
  const kb = new Knowledge({
    storage: new InMemoryStore(),
    scopes: {
      'guest:$orgId': {},
      'org:$orgId': {
        access: [
          { principal: 'self', role: 'owner' },
          { principal: 'guest:$orgId', role: 'viewer' },
        ],
      },
    },
    tools: true,
    importers: reverse ? instances.reverse() : instances,
  });
  const tools = kb.createTools({ principals: [scope] });
  const read = (page: string) => tools.knowledge_read!.execute!({ page }, {});
  return { kb, execute, read, instances };
}
const binding = {
  instanceId: 'mail-local',
  definition: 'mail/reply',
  revision: 'v1',
  minimumRole: 'viewer' as const,
  config: { channel: 'private-config' },
};

describe('callable bindings', () => {
  it('keeps actions out of read-only tools even for the owner', async () => {
    const { kb, execute, read } = setup();
    const { page } = await kb.upsertPage({ scope, path: 'topic', name: 'Topic' });
    await kb.bindAction({ ...binding, pageId: page.id, expectedVersion: page.version });
    expect(await read(page.id)).toHaveProperty('actions');
    const tools = kb.createTools({ principals: [scope], read: true, write: false });
    expect(tools.knowledge_call).toBeUndefined();
    const result = await tools.knowledge_read!.execute!({ page: page.id }, {});
    expect(result).toMatchObject({ page: { name: 'Topic' } });
    expect(result).not.toHaveProperty('actions');
    expect(execute).not.toHaveBeenCalled();
  });
  it('hides editor bindings from viewers without hiding the readable page', async () => {
    const { kb, execute, read } = setup();
    const { page } = await kb.upsertPage({ scope, path: 'topic', name: 'Topic' });
    await kb.bindAction({ ...binding, minimumRole: 'editor', pageId: page.id, expectedVersion: page.version });
    expect(await read(page.id)).toHaveProperty('actions');
    const tools = kb.createTools({ principals: ['guest:acme'] });
    const result = await tools.knowledge_read!.execute!({ page: page.id }, {});
    expect(result).toMatchObject({ page: { name: 'Topic' } });
    expect(result).not.toHaveProperty('actions');
    expect(
      await tools.knowledge_call!.execute!({ ref: page.id, args: { text: 'hello' }, reason: 'Preview' }, {}),
    ).toMatchObject({ status: 'refused', code: 'not_found' });
    expect(execute).not.toHaveBeenCalled();
  });
  it('withholds a running result after replacement even with the same implementation', async () => {
    const { kb, execute } = setup();
    const { page } = await kb.upsertPage({ scope, path: 'topic', name: 'Topic' });
    const initial = await kb.bindAction({ ...binding, pageId: page.id, expectedVersion: page.version });
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<string>();
    execute.mockImplementationOnce(async () => {
      started.resolve();
      return finish.promise;
    });
    const tools = kb.createTools({ principals: [scope] });
    const call = () => tools.knowledge_call!.execute!({ ref: page.id, args: { text: 'hello' }, reason: 'Preview' }, {});
    const pending = call();
    await started.promise;
    try {
      await kb.bindAction({
        ...binding,
        pageId: page.id,
        expectedVersion: initial.version,
        replaceBindingId: initial.actionBindings![0]!.id,
      });
    } finally {
      finish.resolve('superseded result');
    }
    const refused = await pending;
    expect(refused).toMatchObject({ status: 'refused', code: 'conflict' });
    expect(refused).not.toHaveProperty('result');
    expect(await call()).toMatchObject({ status: 'success', result: 'done' });
    expect(execute).toHaveBeenCalledTimes(2);
  });
  it('upgrades only the named binding and fences stale replacements', async () => {
    const { kb, instances, read, execute } = setup();
    const { page } = await kb.upsertPage({ scope, path: 'topic', name: 'Topic' });
    const initial = await kb.bindAction({ ...binding, pageId: page.id, expectedVersion: page.version });
    const named = await kb.bindAction({
      ...binding,
      pageId: page.id,
      action: 'reply',
      expectedVersion: initial.version,
    });
    const [fallback, prior] = named.actionBindings!;
    instances[0]!.actions.reply.revision = 'v2';
    expect(await read(page.id)).not.toHaveProperty('actions');
    const next = {
      ...binding,
      action: 'reply',
      pageId: page.id,
      expectedVersion: named.version,
      revision: 'v2',
      replaceBindingId: prior!.id,
    };
    await expect(kb.bindAction({ ...next, replaceBindingId: undefined })).rejects.toThrow(/already bound/);
    await expect(kb.bindAction({ ...next, replaceBindingId: fallback!.id })).rejects.toThrow();
    await expect(kb.bindAction({ ...next, action: 'missing' })).rejects.toThrow();
    const updated = await kb.bindAction(next);
    expect(updated.id).toBe(page.id);
    expect(updated.actionBindings).toHaveLength(2);
    expect(updated.actionBindings![0]).toEqual(fallback);
    expect(updated.actionBindings![1]!.id).not.toBe(prior!.id);
    await expect(kb.bindAction(next)).rejects.toThrow();
    await expect(kb.bindAction({ ...next, expectedVersion: updated.version })).rejects.toThrow();
    expect(await read(page.id)).toMatchObject({ actions: [{ action: 'reply', revision: 'v2' }] });
    expect(execute).not.toHaveBeenCalled();
  });
  it('rejects non-object inputs at registration and dispatches the advertised object schema', async () => {
    expect(() => setup(false, z.string())).toThrow(/object/);
    const { kb, read } = setup();
    const { page } = await kb.upsertPage({ scope, path: 'topic', name: 'Topic' });
    await kb.bindAction({ ...binding, pageId: page.id, expectedVersion: page.version });
    expect(await read(page.id)).toMatchObject({ actions: [{ ref: page.id, inputSchema: { type: 'object' } }] });
    const tool = kb.createTools({ principals: [scope] }).knowledge_call!;
    expect(await tool.execute!({ ref: page.id, args: { text: 'hello' }, reason: 'Preview' }, {})).toMatchObject({
      status: 'success',
      result: 'done',
    });
  });
  it('keeps raw action metadata out of scoped explorer pages and ancestors', async () => {
    const { kb } = setup();
    const store = await kb.getStorage();
    const { page } = await kb.upsertPage({ scope, path: 'thread', name: 'Thread' });
    const { page: child } = await kb.upsertPage({ scope, path: 'thread/post', name: 'Post' });
    await kb.bindAction({ ...binding, pageId: page.id, expectedVersion: page.version, minimumRole: 'owner' });
    const read = await kb.readScopeFor(['guest:acme']);
    const semantic = await readSemanticPageHit(
      store,
      { kind: 'page', id: page.id, digest: pageDigest((await store.getPage({ id: page.id, read: 'all' }))!) },
      read,
    );
    expect(semantic?.page.id).toBe(page.id);
    expect(semantic?.page).not.toHaveProperty('actionBindings');
    const direct = await readKnowledgePage(store, { pageId: page.id, read });
    const related = await readKnowledgePage(store, { pageId: child.id, read });
    const list = await listKnowledgeTreeChildren(store, { parentId: page.scopeId, read });
    const matches = await searchKnowledgeExplorerPages(store, { query: 'Thread', read });
    for (const pages of [[direct?.page], related?.ancestors, list.pages, matches.map(row => row.page)]) {
      expect(pages).toContainEqual(expect.objectContaining({ id: page.id }));
      expect(JSON.stringify(pages)).not.toContain('actionBindings');
    }
    expect((await readKnowledgePage(store, { pageId: page.id, read: 'all' }))?.page.actionBindings).toHaveLength(1);
  });
  it.each([false, true])('lists reviewed actions without executing or inserting items (reverse=%s)', async reverse => {
    const { kb, read, execute } = setup(reverse);
    const store = await kb.getStorage();
    const { page } = await kb.upsertPage({ scope, path: 'thread', name: 'Thread' });
    await store.sequences!.markSequence({ pageId: page.id, orderBy: 'position' });
    const current = await store.getPage({ id: page.id, read: 'all' });
    await kb.bindAction({ ...binding, pageId: page.id, expectedVersion: current!.version });
    const first = await read(page.id);
    expect(first).toMatchObject({
      actions: [
        {
          ref: page.id,
          action: null,
          description: 'Reply via mail',
          inputSchema: { type: 'object' },
          outputSchema: { type: 'string' },
        },
      ],
      sequence: { items: [] },
    });
    expect(JSON.stringify(first)).not.toContain('private-config');
    const { page: child } = await kb.upsertPage({ scope, path: 'thread/post', name: 'Post' });
    await kb.bindAction({
      ...binding,
      pageId: child.id,
      expectedVersion: child.version,
      instanceId: 'chat-local',
      definition: 'chat/reply',
      action: 'respond',
    });
    expect(await read(child.id)).toMatchObject({ actions: [{ action: 'respond', description: 'Reply via chat' }] });
    expect((await store.sequences!.listItems({ sequenceId: page.id, read: 'all', limit: 10 })).items).toHaveLength(1);
    expect(execute).not.toHaveBeenCalled();
  });
  it('rejects stale, mismatched or missing implementations without updating the target', async () => {
    const { kb, read, execute } = setup();
    const { page } = await kb.upsertPage({ scope, path: 'topic', name: 'Topic' });
    const input = { ...binding, pageId: page.id, expectedVersion: page.version };
    for (const change of [
      { revision: 'v2' },
      { definition: 'chat/reply' },
      { instanceId: 'absent' },
      { expectedVersion: 0 },
    ])
      await expect(kb.bindAction({ ...input, ...change })).rejects.toThrow();
    expect(await read(page.id)).not.toHaveProperty('actions');
    expect(await (await kb.getStorage()).getPage({ id: page.id, read: 'all' })).toEqual(page);
    expect(execute).not.toHaveBeenCalled();
  });
  it('retains identity across edits but never redirects to a replacement at the same path', async () => {
    const { kb, read, execute } = setup();
    const input = { scope, path: 'post', name: 'Post' };
    const { page } = await kb.upsertPage(input);
    await kb.bindAction({ ...binding, pageId: page.id, expectedVersion: page.version });
    await kb.upsertPage({ ...input, name: 'Renamed' });
    expect(await read(page.id)).toMatchObject({ actions: [{ ref: page.id }] });
    await kb.removePage({ scope, path: input.path });
    const replacement = await kb.upsertPage(input);
    expect(replacement.page.id).not.toBe(page.id);
    expect(await read(replacement.page.id)).not.toHaveProperty('actions');
    await expect(kb.bindAction({ ...binding, pageId: page.id, expectedVersion: page.version })).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('knowledge_call', () => {
  async function fixture(reverse = false) {
    const executions: string[] = [];
    const instances = ['mail', 'chat'].map(id => {
      class Source extends KnowledgeImporter({ id, label: id }) {
        readonly service = `service:${id}`;
        readonly actions = {
          reply: {
            description: 'Respond',
            revision: 'v1',
            timeoutMs: 5000,
            inputSchema: z.object({ text: z.string().trim().min(1) }),
            outputSchema: z.string(),
            execute: async ({ args, caller, knowledge, pageId, config, signal, reason }: KnowledgeActionContext) => {
              const { text } = z.object({ text: z.string() }).parse(args);
              executions.push(id);
              if (text === 'throw') throw new Error('unavailable backend');
              if (text === 'invalid') return 42;
              if (text === 'abort')
                return new Promise(resolve => signal.addEventListener('abort', () => resolve('late')));
              expect(await knowledge.read(pageId)).toMatchObject({ page: { name: 'Thread' } });
              return [this.service, config.channel, caller.principals[0], reason, text].join('/');
            },
          },
        };
        async import() {}
      }
      return new Source({ id: `${id}-local`, target: scope + '#thread' });
    });
    const kb = new Knowledge({
      storage: new InMemoryStore(),
      scopes: knowledgeMemoryScopes(),
      tools: true,
      importers: reverse ? instances.reverse() : instances,
    });
    const { page } = await kb.upsertPage({ scope, path: 'thread', name: 'Thread' });
    const store = await kb.getStorage();
    const snapshot = () => store.getPage({ id: page.id, read: 'all' });
    await kb.bindAction({ ...binding, pageId: page.id, expectedVersion: page.version });
    await kb.bindAction({
      ...binding,
      pageId: page.id,
      expectedVersion: (await snapshot())!.version,
      action: 'quick',
      instanceId: 'chat-local',
      definition: 'chat/reply',
      config: { channel: 'short' },
    });
    const call = (input: Record<string, unknown> = {}, principal = scope, abortSignal?: AbortSignal) =>
      kb.createTools({ principals: [principal] }).knowledge_call!.execute!(
        { ref: page.id, args: { text: ' hi ' }, reason: ' explain ', ...input },
        { abortSignal },
      );
    return { call, executions, snapshot, instances, kb, page };
  }
  it.each([true, false])('invokes only the selected instance in either order (reverse=%s)', async reverse => {
    const { call, executions } = await fixture(reverse);
    expect(await call()).toMatchObject({
      status: 'success',
      result: 'service:mail/private-config/org:acme/explain/hi',
    });
    expect(await call({ action: 'quick' })).toMatchObject({
      status: 'success',
      result: 'service:chat/short/org:acme/explain/hi',
    });
    expect(executions).toEqual(['mail', 'chat']);
  });
  it('refuses unknown names, hidden IDs, invalid inputs and revisions without dispatch', async () => {
    const { call, executions, snapshot, instances, page } = await fixture();
    const before = await snapshot();
    expect(await call({ action: 'unknown' })).toMatchObject({ code: 'not_found' });
    expect(await call({ ref: scope + '#thread' })).toMatchObject({ code: 'not_found' });
    expect(await call({}, 'org:elsewhere')).toMatchObject({ code: 'not_found' });
    expect(await call({ args: { text: '  ' } })).toMatchObject({ code: 'invalid_input' });
    expect(await call({ reason: '  ' })).toMatchObject({ code: 'invalid_input' });
    instances[0]!.actions.reply.revision = 'v2';
    expect(await call({ ref: page.id })).toMatchObject({ code: 'unavailable' });
    expect(executions).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });
  it('withholds invalid output, service errors and cancelled results', async () => {
    const { call, snapshot, executions } = await fixture();
    const before = await snapshot();
    expect(await call({ args: { text: 'invalid' } })).toMatchObject({ code: 'invalid_output' });
    expect(await call({ args: { text: 'throw' } })).toMatchObject({ code: 'unavailable' });
    const abort = new AbortController();
    const pending = call({ args: { text: 'abort' } }, scope, abort.signal);
    await vi.waitFor(() => expect(executions).toHaveLength(3));
    abort.abort();
    expect(await pending).toMatchObject({ code: 'cancelled' });
    expect(await snapshot()).toEqual(before);
  });
  it('withholds a completed result if the target disappears during execution', async () => {
    const { call, instances, kb, executions } = await fixture();
    instances[0]!.actions.reply.execute = async () => {
      await kb.removePage({ scope, path: 'thread' });
      return 'withheld';
    };
    const result = await call();
    expect(result).toMatchObject({ status: 'refused', code: 'conflict' });
    expect(result).not.toHaveProperty('result');
    expect(executions).toHaveLength(0);
  });
  it('withholds a result if a scoped input disappears before return', async () => {
    const { call, instances, kb } = await fixture();
    const { page } = await kb.upsertPage({ scope, path: 'extra', name: 'Extra' });
    instances[0]!.actions.reply.execute = async ({ knowledge }: KnowledgeActionContext) => {
      await knowledge.read(page.id);
      await kb.removePage({ scope, path: 'extra' });
      return 'withheld';
    };
    expect(await call()).toMatchObject({ status: 'refused', code: 'conflict' });
  });
  it('expires a non-cooperative action and never returns its result', async () => {
    const { call, instances } = await fixture();
    instances[0]!.actions.reply.execute = async () => new Promise<never>(() => {});
    instances[0]!.actions.reply.timeoutMs = 20;
    expect(await call({ args: { text: 'abort' } })).toMatchObject({ code: 'cancelled' });
  });
});
