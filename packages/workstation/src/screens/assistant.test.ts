import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resourceId, startTestPlatform } from '../test-server.js';
import { renderApp } from '../test-terminal.js';
import type { TestApp } from '../test-terminal.js';

const keys = { escape: '\x1b', up: '\x1b[A' };

const apps: TestApp[] = [];
let server: Awaited<ReturnType<typeof startTestPlatform>> | undefined;
afterEach(async () => {
  for (const app of apps.splice(0)) app.unmount();
  await server?.close();
  server = undefined;
});

const frame = (app: TestApp) => stripVTControlCharacters(app.lastFrame() ?? '');

async function see(app: TestApp, check: () => void) {
  try {
    await vi.waitFor(check);
  } catch (error) {
    throw new Error(`${(error as Error).message}\n\nLast frame:\n${frame(app)}`);
  }
}

async function press(app: TestApp, input: string, expected: string | RegExp) {
  app.stdin.write(input);
  await see(app, () => expect(frame(app)).toMatch(expected));
}

/** The Workstation section is the default view, so the app opens on it. */
async function openAssistant(options: { gateway?: boolean } = {}) {
  server = await startTestPlatform();
  const app = renderApp(
    {
      platform: server.platform,
      resourceId,
      ...(options.gateway === false ? {} : { assistant: server.assistantGateway }),
    },
    { columns: 120, rows: 40 },
  );
  apps.push(app);
  await press(app, '', 'Ask in plain language');
  return { app, server };
}

async function ask(app: TestApp, prompt: string, expected: string | RegExp) {
  app.stdin.write(prompt);
  await see(app, () => expect(frame(app)).toContain(prompt.slice(0, 20)));
  await press(app, '\r', expected);
}

describe('Assistant', () => {
  it('answers a question by calling a read tool through the scripted Gateway', async () => {
    const { app, server } = await openAssistant();

    // The Workstation section is the default view, under its Platform-style name.
    expect(frame(app)).toContain('▸ Workstation');
    expect(frame(app)).not.toContain('Assistant');

    await ask(app, 'Which agents does this project have?', 'This project has 2 agents: Support and Publisher.');
    // The read ran as a tool, visible as its pill, and inference carried the Gateway key.
    expect(frame(app)).toContain('list_agents');
    expect(server.gatewayCalls.length).toBe(2);
    expect(server.gatewayCalls[0]!.authorization).toBe('Bearer gateway-key');
    expect(server.gatewayCalls[0]!.model).toBe('openai/gpt-5-mini');
    // A read never asks for approval.
    expect(frame(app)).not.toContain('Allow?');
  });

  it('asks before a change; declining writes nothing and the model is told', async () => {
    const { app, server } = await openAssistant();

    await ask(app, 'Set the Support agent description to "Pushy update"', 'Allow?');
    expect(frame(app)).toContain('update_agent_config');
    expect(frame(app)).toContain('Change description of agent "Support"');
    // Nothing is written while the card waits.
    expect(server.agentConfig.patches()).toHaveLength(0);

    await press(app, 'n', 'Understood — I left it unchanged.');
    expect(server.agentConfig.patches()).toHaveLength(0);
    expect(server.agentConfig.stored.get('support')!.description).toBe('Answers customer questions');
    // The declined result went back to the model instead of being retried.
    expect(server.gatewayCalls.at(-1)!.wire).toContain('declined');
  });

  it('makes an approved change, which persists on the Platform', async () => {
    const { app, server } = await openAssistant();

    await ask(app, 'Set the Support agent description to "Handles refunds"', 'Allow?');
    await press(app, 'y', 'Done — I updated the Support agent description.');

    expect(server.agentConfig.patches()).toHaveLength(1);
    expect(server.agentConfig.patches()[0]).toMatchObject({
      agentId: 'support',
      body: { description: 'Handles refunds' },
    });
    expect(server.agentConfig.stored.get('support')!.description).toBe('Handles refunds');
  });

  it('shows a setup state without a Gateway key instead of crashing or calling anything', async () => {
    const saved = process.env.MASTRA_GATEWAY_API_KEY;
    delete process.env.MASTRA_GATEWAY_API_KEY;
    try {
      const { app, server } = await openAssistant({ gateway: false });
      await ask(app, 'Which agents does this project have?', /MASTRA_GATEWAY_API_KEY/);
      expect(frame(app)).toContain('Setup needed');
      expect(server.gatewayCalls).toHaveLength(0);
    } finally {
      if (saved !== undefined) process.env.MASTRA_GATEWAY_API_KEY = saved;
    }
  });

  it('keeps the prompt draft when switching sections and back', async () => {
    const { app } = await openAssistant();

    app.stdin.write('half-written question');
    await see(app, () => expect(frame(app)).toContain('half-written question'));
    await press(app, keys.escape, '↑↓ move');
    await press(app, '1', 'Managed agents');
    await press(app, keys.escape, '↑↓ move');
    app.stdin.write(keys.up);
    await press(app, '\r', 'half-written question');
  });
});
