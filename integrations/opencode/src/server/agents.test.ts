import { afterEach, describe, expect, it } from 'vitest';
import { fakeHost, startRuntime } from '../../test/fixtures/model-path.js';
import type { FakeHostOptions } from '../../test/fixtures/model-path.js';
import { helperKey, helperSession, register, resolveRoleModel } from './agents.js';
import { helperState } from './model-state.js';

const SESSION = 'ses_observed';
const sonnet = { providerID: 'anthropic', id: 'claude-sonnet-5' };
const haiku = { providerID: 'anthropic', id: 'claude-haiku-5-5' };
const flash = { providerID: 'anthropic', id: 'gemini-flash-proxy' };
const gone = { providerID: 'google', id: 'gemini-3-pro' };
const variants = [{ id: 'high' }, { id: 'medium' }, { id: 'low' }, { id: 'minimal' }];

// The observed session runs on Sonnet; the provider also offers two small-model families.
function host(overrides: FakeHostOptions = {}) {
  return fakeHost({
    models: [sonnet, { ...haiku, family: 'claude-haiku' }, { ...flash, family: 'gemini-flash' }],
    sessions: [{ id: SESSION, model: sonnet }],
    ...overrides,
  });
}

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

// The title and session-model fallbacks run in test/contract/model.test.ts.
it.each<[string, FakeHostOptions, object]>([
  [
    'agents.mastra-observer.model',
    { agents: { 'mastra-observer': { model: haiku } } },
    { ref: haiku, source: 'agent' },
  ],
  [
    "a configured model's lowest reasoning variant",
    { models: [sonnet, { ...haiku, variants }], agents: { 'mastra-observer': { model: haiku } } },
    { ref: { ...haiku, variant: 'minimal' }, source: 'agent' },
  ],
  [
    // OpenCode's family order puts gemini-flash before claude-haiku.
    'the small model when the configured one is unavailable',
    { agents: { 'mastra-observer': { model: gone } } },
    { ref: flash, source: 'small' },
  ],
  [
    'a lower variant than the session runs at',
    { models: [{ ...sonnet, variants }], sessions: [{ id: SESSION, model: { ...sonnet, variant: 'high' } }] },
    { ref: { ...sonnet, variant: 'minimal' }, source: 'session' },
  ],
  [
    "the default provider's small model for a session without a model",
    { sessions: [{ id: SESSION }], defaultModel: sonnet },
    { ref: flash, source: 'small' },
  ],
])('picks %s', async (_label, options, expected) => {
  expect(await resolveRoleModel(host(options).ctx, 'observer', SESSION)).toEqual(expected);
});

describe('hidden agents and helper sessions', () => {
  // Primary and hidden keep them out of the subagent tool, the pickers and @ mentions.
  it('registers both roles like the title agent, with every permission denied', async () => {
    const fake = host();
    const { runtime, close } = await startRuntime(fake.ctx);
    closers.push(close);
    await register(fake.ctx, runtime);

    for (const id of ['mastra-observer', 'mastra-reflector']) {
      expect(fake.agents.get(id)).toMatchObject({
        mode: 'primary',
        hidden: true,
        permissions: [{ action: '*', resource: '*', effect: 'deny' }],
      });
    }
  });

  it('drops the stored keys and cached helpers of a deleted session', async () => {
    const fake = host();
    const { runtime, close } = await startRuntime(fake.ctx);
    closers.push(close);
    await register(fake.ctx, runtime);
    await helperSession(fake.ctx, runtime, SESSION, 'observer', haiku);
    await helperSession(fake.ctx, runtime, SESSION, 'reflector', flash);
    fake.storage.set(helperKey('ses_other', 'observer'), { sessionID: 'ses_x', model: haiku });

    fake.emit({ type: 'session.deleted', data: { sessionID: SESSION } });
    while (fake.storage.size > 1) await new Promise(resolve => setTimeout(resolve, 5));

    expect([...fake.storage.keys()]).toEqual([helperKey('ses_other', 'observer')]);
    expect([...helperState(runtime).entries.keys()]).toEqual([]);
  });
});
