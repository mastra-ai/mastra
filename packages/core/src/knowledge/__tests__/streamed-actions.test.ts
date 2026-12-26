import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryStore } from '../../storage/mock';
import type { KnowledgeActionContext } from '../index';
import { Knowledge, KnowledgeImporter } from '../index';

const scope = 'org:acme';

async function setup(execute: (context: KnowledgeActionContext) => Promise<string>, timeoutMs = 2000) {
  class Source extends KnowledgeImporter({ id: 'shell', label: 'Shell' }) {
    readonly actions = {
      run: {
        description: 'Run a command',
        inputSchema: z.object({}),
        outputSchema: z.string(),
        revision: 'v1',
        timeoutMs,
        execute,
      },
    };
    async import() {}
  }
  const kb = new Knowledge({
    storage: new InMemoryStore(),
    scopes: { 'org:$orgId': { access: [{ principal: 'self', role: 'owner' }] } },
    tools: true,
    importers: [new Source({ id: 'shell-local', target: `${scope}#project` })],
  });
  const { page } = await kb.upsertPage({ scope, path: 'project', name: 'Project' });
  const binding = {
    pageId: page.id,
    instanceId: 'shell-local',
    definition: 'shell/run',
    revision: 'v1',
    minimumRole: 'editor' as const,
  };
  const bound = await kb.bindAction({ ...binding, expectedVersion: page.version });
  const revoke = () =>
    kb.bindAction({ ...binding, expectedVersion: bound.version, replaceBindingId: bound.actionBindings![0]!.id });
  const tool = kb.createTools({ principals: [scope] }).knowledge_call!;
  const call = (context: object = {}) =>
    tool.execute!({ ref: page.id, args: {}, reason: 'Check the build' }, context as never);
  return { call, revoke };
}
const chunk = (output: string) => ({ type: 'data-output' as const, data: { output } });

describe('streamed action output', () => {
  it('delivers ordered transient chunks before the result', async () => {
    const seen: unknown[] = [];
    const first = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const { call } = await setup(async ({ writer, caller }) => {
      expect(caller.toolCallId).toBe('call-1');
      void writer!.custom(chunk('one'));
      void writer!.custom(chunk('two'));
      await finish.promise;
      void writer!.custom(chunk('three'));
      return 'done';
    });
    const custom = vi.fn(async (value: unknown) => {
      seen.push(value);
      first.resolve();
    });
    const pending = call({ writer: { custom }, agent: { toolCallId: 'call-1' } }).then((result: unknown) => {
      seen.push('result');
      return result;
    });
    await first.promise;
    expect(seen).not.toContain('result');
    finish.resolve();
    expect(await pending).toMatchObject({ status: 'success', result: 'done' });
    expect(seen).toEqual([...['one', 'two', 'three'].map(o => ({ ...chunk(o), transient: true })), 'result']);
  });

  it('stops a running action and withholds output once access is lost', async () => {
    const custom = vi.fn(async () => {});
    let aborted = false;
    const { call, revoke } = await setup(async ({ writer, signal }) => {
      await writer!.custom(chunk('allowed'));
      await revoke();
      await writer!.custom(chunk('withheld'));
      aborted = signal.aborted;
      await writer!.custom(chunk('also withheld'));
      return 'done';
    });
    const result = await call({ writer: { custom } });
    expect(result).toMatchObject({ status: 'refused', code: 'conflict' });
    expect(result).not.toHaveProperty('result');
    await vi.waitFor(() => expect(aborted).toBe(true));
    expect(custom.mock.calls).toEqual([[{ ...chunk('allowed'), transient: true }]]);
  });

  it('drops writes made after the action returned', async () => {
    const custom = vi.fn(async () => {});
    let late: KnowledgeActionContext['writer'];
    const { call } = await setup(async ({ writer }) => {
      late = writer;
      return 'done';
    });
    expect(await call({ writer: { custom } })).toMatchObject({ status: 'success' });
    await late!.custom(chunk('late'));
    expect(custom).not.toHaveBeenCalled();
  });

  it('keeps the outcome when the stream fails or is missing', async () => {
    const { call } = await setup(async ({ writer }) => {
      await writer?.custom(chunk('one'));
      return writer ? 'streamed' : 'plain';
    });
    const custom = vi.fn(async () => {
      throw new Error('closed');
    });
    expect(await call({ writer: { custom } })).toMatchObject({ status: 'success', result: 'streamed' });
    expect(custom).toHaveBeenCalledOnce();
    expect(await call()).toMatchObject({ status: 'success', result: 'plain' });
  });

  it('reports cancellation when a reader stalls past the time limit', async () => {
    const { call } = await setup(async ({ writer }) => {
      void writer!.custom(chunk('one'));
      return 'done';
    }, 30);
    const custom = () => new Promise<void>(() => {});
    expect(await call({ writer: { custom } })).toMatchObject({ status: 'refused', code: 'cancelled' });
  });
});
