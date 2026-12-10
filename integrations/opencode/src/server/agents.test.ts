import { describe, expect, it } from 'vitest';
import { helperKey, helperSession, register, reportRoleModel, resolveRoleModel } from './agents.js';
import { fakeHost, fakeRuntime } from './model-path.fixture.js';

const SESSION = 'ses_observed';
const sonnet = { providerID: 'anthropic', id: 'claude-sonnet-5' };
const haiku = { providerID: 'anthropic', id: 'claude-haiku-5-5' };
const flash = { providerID: 'anthropic', id: 'gemini-flash-proxy' };
const luna = { providerID: 'openai', id: 'gpt-luna-mini' };

/** A host where the observed session runs on Sonnet and the catalogue holds small models. */
function host(overrides: Parameters<typeof fakeHost>[0] = {}) {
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

describe('which model the Observer and Reflector use', () => {
  it('uses agents.observer.model when the user set one', async () => {
    const { ctx } = host({ agents: { observer: { model: haiku }, title: { model: flash } } });
    expect(await resolveRoleModel(ctx, 'observer', SESSION)).toEqual({ ref: haiku, source: 'agent' });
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

  it('uses the server default for a session that has no model yet', async () => {
    const { ctx } = host({ models: [sonnet], sessions: [{ id: SESSION }], defaultModel: sonnet });
    expect(await resolveRoleModel(ctx, 'observer', SESSION)).toEqual({ ref: sonnet, source: 'default' });
  });

  it('names agents.observer.model when nothing is available', async () => {
    const { ctx } = host({ models: [], sessions: [{ id: SESSION }] });
    await expect(resolveRoleModel(ctx, 'observer', SESSION)).rejects.toThrow('agents.observer.model');
  });

  it('shows the resolved models in the session status for the TUI', async () => {
    const { ctx } = host({ agents: { observer: { model: { ...haiku, variant: 'low' } } } });
    const runtime = fakeRuntime(ctx);
    reportRoleModel(runtime, SESSION, 'observer', await resolveRoleModel(ctx, 'observer', SESSION));
    expect(runtime.status.get(SESSION).models).toEqual({ observer: 'anthropic/claude-haiku-5-5#low', reflector: '' });
  });
});

describe('helper sessions', () => {
  it('creates one hidden child session on first use and remembers it', async () => {
    const fake = host();
    const runtime = fakeRuntime(fake.ctx);

    const first = await helperSession(fake.ctx, runtime, SESSION, 'observer', haiku);
    const again = await helperSession(fake.ctx, runtime, SESSION, 'observer', haiku);

    expect(again).toBe(first);
    expect(fake.created).toEqual([
      { id: first, parentID: SESSION, agent: 'observer', model: haiku, title: 'Observational Memory' },
    ]);
    expect(fake.storage.get(helperKey(SESSION, haiku))).toEqual({ sessionID: first });
  });

  it('shares one helper when both roles resolve to the same model, and starts another for a different one', async () => {
    const fake = host();
    const runtime = fakeRuntime(fake.ctx);

    const [observer, reflector] = await Promise.all([
      helperSession(fake.ctx, runtime, SESSION, 'observer', haiku),
      helperSession(fake.ctx, runtime, SESSION, 'reflector', haiku),
    ]);
    const other = await helperSession(fake.ctx, runtime, SESSION, 'reflector', flash);

    expect(reflector).toBe(observer);
    expect(other).not.toBe(observer);
    expect(fake.created.map(session => session.agent)).toEqual(['observer', 'reflector']);
  });

  it('reuses a helper stored by an earlier server run', async () => {
    const fake = host({
      sessions: [
        { id: SESSION, model: sonnet },
        { id: 'ses_old', parentID: SESSION },
      ],
    });
    fake.storage.set(helperKey(SESSION, haiku), { sessionID: 'ses_old' });

    expect(await helperSession(fake.ctx, fakeRuntime(fake.ctx), SESSION, 'observer', haiku)).toBe('ses_old');
    expect(fake.created).toEqual([]);
  });

  it('replaces a stored helper that no longer exists', async () => {
    const fake = host();
    fake.storage.set(helperKey(SESSION, haiku), { sessionID: 'ses_gone' });

    const helper = await helperSession(fake.ctx, fakeRuntime(fake.ctx), SESSION, 'observer', haiku);

    expect(helper).not.toBe('ses_gone');
    expect(fake.storage.get(helperKey(SESSION, haiku))).toEqual({ sessionID: helper });
  });

  it('switches the helper when only the configured variant changed', async () => {
    const fake = host({
      sessions: [
        { id: SESSION, model: sonnet },
        { id: 'ses_old', parentID: SESSION },
      ],
    });
    fake.storage.set(helperKey(SESSION, haiku), { sessionID: 'ses_old' });
    const high = { ...haiku, variant: 'high' };

    expect(await helperSession(fake.ctx, fakeRuntime(fake.ctx), SESSION, 'observer', high)).toBe('ses_old');
    expect(fake.switched).toEqual([{ sessionID: 'ses_old', model: high }]);
    expect(fake.storage.get(helperKey(SESSION, haiku))).toEqual({ sessionID: 'ses_old', variant: 'high' });
  });

  it('leaves no stored keys behind when the observed session is deleted', async () => {
    const fake = host();
    const runtime = fakeRuntime(fake.ctx);
    await register(fake.ctx, runtime);
    await helperSession(fake.ctx, runtime, SESSION, 'observer', haiku);
    await helperSession(fake.ctx, runtime, SESSION, 'reflector', flash);
    fake.storage.set('helper/ses_other/anthropic/claude-haiku-5-5', { sessionID: 'ses_x' });

    await runtime.deleted(SESSION);

    expect([...fake.storage.keys()]).toEqual(['helper/ses_other/anthropic/claude-haiku-5-5']);
  });

  it('does not store a helper whose creation finished after the observed session was deleted', async () => {
    const fake = host();
    const runtime = fakeRuntime(fake.ctx);
    await register(fake.ctx, runtime);
    const create = fake.ctx.session.create;
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    fake.ctx.session.create = (async (...args: Parameters<typeof create>) => {
      await gate;
      return create(...args);
    }) as typeof create;

    const pending = helperSession(fake.ctx, runtime, SESSION, 'observer', haiku);
    await runtime.deleted(SESSION);
    release();

    await expect(pending).rejects.toThrow('was deleted');
    expect(fake.storage.size).toBe(0);
  });
});
