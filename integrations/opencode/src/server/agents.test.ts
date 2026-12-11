import { afterEach, describe, expect, it } from 'vitest';
import { fakeHost, startRuntime } from '../../test/fixtures/model-path.js';
import type { FakeHostOptions } from '../../test/fixtures/model-path.js';
import { helperKey, helperSession, register, reportRoleModel, resolveRoleModel } from './agents.js';
import { helperState } from './model-state.js';

const SESSION = 'ses_observed';
const sonnet = { providerID: 'anthropic', id: 'claude-sonnet-5' };
const haiku = { providerID: 'anthropic', id: 'claude-haiku-5-5' };
const flash = { providerID: 'anthropic', id: 'gemini-flash-proxy' };
const luna = { providerID: 'openai', id: 'gpt-luna-mini' };
const reasoningVariants = [{ id: 'high' }, { id: 'medium' }, { id: 'low' }, { id: 'minimal' }];

/** A host where the observed session runs on Sonnet and the catalogue holds small models. */
function host(overrides: FakeHostOptions = {}) {
  return fakeHost({
    models: [
      sonnet,
      { ...haiku, family: 'claude-haiku' },
      { ...flash, family: 'gemini-flash' },
      { ...luna, family: 'gpt-luna' },
    ],
    sessions: [{ id: SESSION, model: sonnet }],
    ...overrides,
  });
}

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/** The fake host with the plugin's real runtime and the agents module registered. */
async function withRuntime(fake: ReturnType<typeof host>) {
  const { runtime, close } = await startRuntime(fake.ctx);
  closers.push(close);
  await register(fake.ctx, runtime);
  return runtime;
}

/** Polls until `ready` holds; a stuck handler fails the test through its timeout. */
async function waitFor(ready: () => boolean): Promise<void> {
  while (!ready()) await new Promise(resolve => setTimeout(resolve, 5));
}

describe('which model the Observer and Reflector use', () => {
  it('uses agents.observer.model when the user set one', async () => {
    const { ctx } = host({ agents: { observer: { model: haiku }, title: { model: flash } } });
    expect(await resolveRoleModel(ctx, 'observer', SESSION)).toEqual({ ref: haiku, source: 'agent' });
  });

  it('runs a configured model without a variant at its lowest reasoning variant, as OpenCode does for titles', async () => {
    const { ctx } = host({
      models: [sonnet, { ...haiku, variants: reasoningVariants }],
      agents: { observer: { model: haiku } },
    });
    expect((await resolveRoleModel(ctx, 'observer', SESSION)).ref).toEqual({ ...haiku, variant: 'minimal' });
  });

  it('keeps the variant the user configured', async () => {
    const { ctx } = host({
      models: [sonnet, { ...haiku, variants: reasoningVariants }],
      agents: { observer: { model: { ...haiku, variant: 'high' } } },
    });
    expect((await resolveRoleModel(ctx, 'observer', SESSION)).ref).toEqual({ ...haiku, variant: 'high' });
  });

  it("falls back to the title agent's model, the user's existing small-model setting", async () => {
    const { ctx } = host({ agents: { observer: {}, title: { model: haiku } } });
    expect(await resolveRoleModel(ctx, 'reflector', SESSION)).toEqual({ ref: haiku, source: 'title' });
  });

  it('skips a configured model that is not available, such as a provider the user signed out of', async () => {
    const gone = { providerID: 'google', id: 'gemini-3-pro' };
    const { ctx } = host({ agents: { observer: { model: gone }, title: { model: gone } } });
    // The small model of the session's provider, in OpenCode's family order: gemini-flash before
    // claude-haiku; gpt-luna belongs to another provider.
    expect(await resolveRoleModel(ctx, 'observer', SESSION)).toEqual({ ref: flash, source: 'small' });
  });

  it("uses the session's own model when its provider has no small model", async () => {
    const { ctx } = host({ models: [sonnet], agents: {} });
    expect(await resolveRoleModel(ctx, 'observer', SESSION)).toEqual({ ref: sonnet, source: 'session' });
  });

  it('runs the Observer below the high reasoning variant the session uses', async () => {
    const { ctx } = host({
      models: [{ ...sonnet, variants: reasoningVariants }],
      sessions: [{ id: SESSION, model: { ...sonnet, variant: 'high' } }],
    });
    expect((await resolveRoleModel(ctx, 'observer', SESSION)).ref).toEqual({ ...sonnet, variant: 'minimal' });
  });

  it("keeps the session's variant when the model has no lower one", async () => {
    const { ctx } = host({
      models: [{ ...sonnet, variants: [{ id: 'low' }, { id: 'high' }] }],
      sessions: [{ id: SESSION, model: { ...sonnet, variant: 'low' } }],
    });
    // `low` does not rank below `low`, so it is not a lowering.
    expect((await resolveRoleModel(ctx, 'observer', SESSION)).ref).toEqual({ ...sonnet, variant: 'low' });
  });

  it('does not offer a disabled or inactive small model', async () => {
    const { ctx } = host({
      models: [
        sonnet,
        { ...haiku, family: 'claude-haiku', enabled: false },
        { ...flash, family: 'gemini-flash', status: 'deprecated' },
      ],
    });
    expect(await resolveRoleModel(ctx, 'observer', SESSION)).toEqual({ ref: sonnet, source: 'session' });
  });

  it("uses the small model of the server default's provider for a session that has no model yet", async () => {
    const { ctx } = host({ sessions: [{ id: SESSION }], defaultModel: sonnet });
    expect(await resolveRoleModel(ctx, 'observer', SESSION)).toEqual({ ref: flash, source: 'small' });
  });

  it('uses the server default when its provider has no small model', async () => {
    const { ctx } = host({ models: [sonnet], sessions: [{ id: SESSION }], defaultModel: sonnet });
    expect(await resolveRoleModel(ctx, 'observer', SESSION)).toEqual({ ref: sonnet, source: 'default' });
  });

  it('names agents.observer.model when nothing is available', async () => {
    const { ctx } = host({ models: [], sessions: [{ id: SESSION }] });
    await expect(resolveRoleModel(ctx, 'observer', SESSION)).rejects.toThrow('agents.observer.model');
  });

  it('shows the resolved models in the session status for the TUI', async () => {
    const fake = host({ agents: { observer: { model: { ...haiku, variant: 'low' } } } });
    const runtime = await withRuntime(fake);
    reportRoleModel(runtime, SESSION, 'observer', await resolveRoleModel(fake.ctx, 'observer', SESSION));
    expect(runtime.status.get(SESSION).models).toEqual({ observer: 'anthropic/claude-haiku-5-5#low', reflector: '' });
  });
});

describe('helper sessions', () => {
  it("creates one hidden child session per role on that role's first call and remembers it", async () => {
    const fake = host();
    const runtime = await withRuntime(fake);

    const observer = await helperSession(fake.ctx, runtime, SESSION, 'observer', haiku);
    expect(await helperSession(fake.ctx, runtime, SESSION, 'observer', haiku)).toBe(observer);
    expect(fake.created).toHaveLength(1);
    const reflector = await helperSession(fake.ctx, runtime, SESSION, 'reflector', haiku);

    expect(reflector).not.toBe(observer);
    expect(fake.created).toEqual([
      { id: observer, parentID: SESSION, agent: 'observer', model: haiku, title: 'Observational Memory: observer' },
      { id: reflector, parentID: SESSION, agent: 'reflector', model: haiku, title: 'Observational Memory: reflector' },
    ]);
    expect(fake.storage.get(helperKey(SESSION, 'observer'))).toEqual({ sessionID: observer, model: haiku });
  });

  it('creates one helper when two calls of a role start together', async () => {
    const fake = host();
    const runtime = await withRuntime(fake);
    const [a, b] = await Promise.all([
      helperSession(fake.ctx, runtime, SESSION, 'observer', haiku),
      helperSession(fake.ctx, runtime, SESSION, 'observer', haiku),
    ]);
    expect(a).toBe(b);
    expect(fake.created).toHaveLength(1);
  });

  it('reuses a helper stored by an earlier server run', async () => {
    const fake = host({
      sessions: [
        { id: SESSION, model: sonnet },
        { id: 'ses_old', parentID: SESSION },
      ],
    });
    fake.storage.set(helperKey(SESSION, 'observer'), { sessionID: 'ses_old', model: haiku });
    const runtime = await withRuntime(fake);

    expect(await helperSession(fake.ctx, runtime, SESSION, 'observer', haiku)).toBe('ses_old');
    expect(fake.created).toEqual([]);
    expect(fake.switched).toEqual([]);
  });

  it('replaces a stored helper that no longer exists', async () => {
    const fake = host();
    fake.storage.set(helperKey(SESSION, 'observer'), { sessionID: 'ses_gone', model: haiku });
    const runtime = await withRuntime(fake);

    const helper = await helperSession(fake.ctx, runtime, SESSION, 'observer', haiku);

    expect(helper).not.toBe('ses_gone');
    expect(fake.storage.get(helperKey(SESSION, 'observer'))).toEqual({ sessionID: helper, model: haiku });
  });

  it('switches the helper when the configured model or variant changes while the server runs', async () => {
    const fake = host();
    const runtime = await withRuntime(fake);
    const helper = await helperSession(fake.ctx, runtime, SESSION, 'observer', haiku);
    const high = { ...haiku, variant: 'high' };

    expect(await helperSession(fake.ctx, runtime, SESSION, 'observer', high)).toBe(helper);
    expect(await helperSession(fake.ctx, runtime, SESSION, 'observer', high)).toBe(helper);
    expect(await helperSession(fake.ctx, runtime, SESSION, 'observer', flash)).toBe(helper);

    expect(fake.switched).toEqual([
      { sessionID: helper, model: high },
      { sessionID: helper, model: flash },
    ]);
    expect(fake.created).toHaveLength(1);
    expect(fake.storage.get(helperKey(SESSION, 'observer'))).toEqual({ sessionID: helper, model: flash });
  });

  it('creates a new helper on the next call after the helper was deleted from outside', async () => {
    const fake = host();
    const runtime = await withRuntime(fake);
    const first = await helperSession(fake.ctx, runtime, SESSION, 'observer', haiku);

    fake.sessions.delete(first);
    fake.emit({ type: 'session.deleted', data: { sessionID: first } });
    await waitFor(() => !fake.storage.has(helperKey(SESSION, 'observer')));

    const second = await helperSession(fake.ctx, runtime, SESSION, 'observer', haiku);
    expect(second).not.toBe(first);
    expect(fake.storage.get(helperKey(SESSION, 'observer'))).toEqual({ sessionID: second, model: haiku });
  });

  it('leaves no stored keys or cached helpers behind when the observed session is deleted', async () => {
    const fake = host();
    const runtime = await withRuntime(fake);
    await helperSession(fake.ctx, runtime, SESSION, 'observer', haiku);
    await helperSession(fake.ctx, runtime, SESSION, 'reflector', flash);
    fake.storage.set('helper/ses_other/observer', { sessionID: 'ses_x', model: haiku });

    fake.emit({ type: 'session.deleted', data: { sessionID: SESSION } });
    await waitFor(() => fake.storage.size === 1);

    expect([...fake.storage.keys()]).toEqual(['helper/ses_other/observer']);
    // The cache is empty too: a call for the deleted session does not hand out its old helper.
    await expect(helperSession(fake.ctx, runtime, SESSION, 'observer', haiku)).rejects.toThrow('was deleted');
  });

  it('removes a helper whose creation finished after the observed session was deleted', async () => {
    const fake = host();
    const runtime = await withRuntime(fake);
    const create = fake.ctx.session.create;
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    fake.ctx.session.create = (async (...args: Parameters<typeof create>) => {
      await gate;
      return create(...args);
    }) as typeof create;

    const pending = helperSession(fake.ctx, runtime, SESSION, 'observer', haiku);
    fake.emit({ type: 'session.deleted', data: { sessionID: SESSION } });
    await waitFor(() => helperState(runtime).deleted.has(SESSION));
    release();

    await expect(pending).rejects.toThrow('was deleted');
    expect(fake.storage.size).toBe(0);
    expect(fake.removed).toEqual([fake.created[0]!.id]);
  });
});
