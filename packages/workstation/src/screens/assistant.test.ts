import { existsSync, readFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectId, reply, resourceId, startTestPlatform } from '../test-server.js';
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

async function see(app: TestApp, check: () => void, timeout?: number) {
  try {
    await vi.waitFor(check, timeout ? { timeout } : undefined);
  } catch (error) {
    throw new Error(`${(error as Error).message}\n\nLast frame:\n${frame(app)}`);
  }
}

async function press(app: TestApp, input: string, expected: string | RegExp, timeout?: number) {
  app.stdin.write(input);
  await see(app, () => expect(frame(app)).toMatch(expected), timeout);
}

/** Coding steps run real processes in a fixture sandbox: install, clone, run. */
const SANDBOX_STEP_MS = 20_000;

/** The Workstation section is the default view, so the app opens on it. */
async function openAssistant(
  options: { gateway?: 'full' | 'url-only'; keyStore?: AssistantKeyStore; userName?: string } = {},
) {
  server = await startTestPlatform();
  const coding = { pollMs: 50 };
  const gateway =
    options.gateway === 'url-only'
      ? { gatewayUrl: server.assistantGateway.gatewayUrl, keyStore: options.keyStore, coding }
      : { ...server.assistantGateway, keyStore: options.keyStore, coding };
  const app = renderApp(
    { platform: server.platform, resourceId, assistant: gateway, userName: options.userName },
    { columns: 120, rows: 40 },
  );
  apps.push(app);
  await press(app, '', 'Ask about agents');
  return { app, server };
}

type AssistantKeyStore = NonNullable<import('../index.js').AssistantGatewayOptions['keyStore']>;

/** Creation tests need the env fallback out of the way; a configured env key would win. */
async function withoutEnvKey(run: () => Promise<void>) {
  const saved = process.env.MASTRA_GATEWAY_API_KEY;
  delete process.env.MASTRA_GATEWAY_API_KEY;
  try {
    await run();
  } finally {
    if (saved !== undefined) process.env.MASTRA_GATEWAY_API_KEY = saved;
  }
}

async function ask(app: TestApp, prompt: string, expected: string | RegExp) {
  app.stdin.write(prompt);
  await see(app, () => expect(frame(app)).toContain(prompt.slice(0, 20)));
  await press(app, '\r', expected);
}

describe('Assistant', () => {
  it('welcomes the signed-in person by name, with the organization and project it works in', async () => {
    const { app } = await openAssistant({ userName: 'Ada' });
    await press(app, '', /Hi Ada\. Operator works in .+› Local project\.\s*$/m);
  });

  it('welcomes without a name when the launcher has none', async () => {
    const { app } = await openAssistant();
    await press(app, '', /│\s+Operator works in .*Local project\.\s*$/m);
    expect(frame(app)).not.toContain('Hi ');
  });

  it('answers a question by calling a read tool through the scripted Gateway', async () => {
    const { app, server } = await openAssistant();

    // The Workstation section is the default view, under its Platform-style name.
    expect(frame(app)).toContain('▸ Workstation');
    expect(frame(app)).not.toContain('Assistant');

    // While the read waits on the Platform, the working row names it.
    const release = server.holdAgentLists();
    await ask(app, 'Which agents does this project have?', /running list_agents\s+\d+s · Esc to interrupt/);
    // The footer names what Esc does now, and goes back to navigation once the answer is in.
    expect(frame(app)).toContain('Esc interrupt · Ctrl+R refresh');
    release();
    await press(app, '', 'This project has 2 agents: Support and Publisher.');
    await press(app, '', 'Esc navigation · Ctrl+R refresh');
    // The read ran as a tool, visible as its pill, and inference carried the Gateway key.
    expect(frame(app)).toContain('list_agents');
    expect(server.gatewayCalls.length).toBe(2);
    expect(server.gatewayCalls[0]!.authorization).toBe('Bearer gateway-key');
    expect(server.gatewayCalls[0]!.model).toBe('openai/gpt-5-mini');
    // A read never asks for approval.
    expect(frame(app)).not.toContain('Allow?');
  });

  it('takes a multi-line prompt: Shift+Enter, Alt+Enter and Ctrl+J start lines, pasted lines stay, Enter sends', async () => {
    const { app, server } = await openAssistant();
    await press(app, 'Summarize the backlog', 'Summarize the backlog');
    await press(app, '\x1b[13;2u', /→ Summarize the backlog\s*\n.*\n?/);
    await press(app, 'by team', /→ Summarize the backlog[^\n]*\n[^\n]*by team/);
    await press(app, '\x1b\r', /by team/);
    await press(app, 'and owner', /by team[^\n]*\n[^\n]*and owner/);
    await press(app, '\n', /and owner/);
    await press(app, '\x1b[200~- refunds\r\n- billing\x1b[201~', /- refunds[^\n]*\n[^\n]*- billing/);
    // ↑ moves inside the prompt rather than leaving it.
    app.stdin.write('\x1b[A');
    await press(app, ' (EU)', /- refunds \(EU\)[^\n]*\n[^\n]*- billing/);
    expect(server.gatewayCalls.length).toBe(0);
    await press(app, '\r', /Ready/);
    await see(app, () => expect(server.gatewayCalls.length).toBeGreaterThan(0));
    const users = (JSON.parse(server.gatewayCalls[0]!.wire) as Array<{ role: string; content: unknown }>).filter(
      message => message.role === 'user',
    );
    expect(JSON.stringify(users.at(-1)!.content)).toContain(
      JSON.stringify('Summarize the backlog\nby team\nand owner\n- refunds (EU)\n- billing').slice(1, -1),
    );
  });

  it('asks before a change; declining writes nothing and the model is told', async () => {
    const { app, server } = await openAssistant();

    await ask(app, 'Set the Support agent description to "Pushy update"', 'Allow?');
    expect(frame(app)).toContain('update_agent_config');
    // The working row says the run waits on you, not that the tool is running, and Esc declines.
    expect(frame(app)).toMatch(/awaiting approval\s+\d+s · Esc to decline/);
    expect(frame(app)).toContain('Esc decline · Ctrl+R refresh');
    expect(frame(app)).not.toContain('running update_agent_config');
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

  it('creates a Gateway key for itself on the first question and reuses it', async () =>
    withoutEnvKey(async () => {
      const { app, server } = await openAssistant({ gateway: 'url-only' });

      await ask(app, 'Which agents does this project have?', 'This project has 2 agents: Support and Publisher.');
      // One key was created, labeled and spend-limited, and inference ran on it.
      expect(server.gatewayKeys.created).toHaveLength(1);
      expect(server.gatewayKeys.created[0]).toMatchObject({
        projectId,
        body: { label: 'Mastra Workstation', spendLimit: { limitUsd: '25', reset: { every: 1, unit: 'month' } } },
      });
      expect(server.gatewayCalls.at(-1)!.authorization).toBe('Bearer created-gateway-key-1');
      expect(frame(app)).toContain('✓ Operator is set up: created the "Mastra Workstation" Gateway key');
      // The key itself never renders.
      expect(frame(app)).not.toContain('created-gateway-key-1');

      // The next question reuses the created key instead of creating another.
      await ask(app, 'Which agents does this project have?', /This project has 2 agents.*This project has 2 agents/s);
      expect(server.gatewayKeys.created).toHaveLength(1);
    }));

  it('reads the key store before creating a key, and saves the key it creates', async () =>
    withoutEnvKey(async () => {
      // A stored key means nothing is created.
      const stored: Record<string, { keyId: string; apiKey: string }> = {
        [projectId]: { keyId: 'wk-existing', apiKey: 'gateway-key' },
      };
      const store: AssistantKeyStore = {
        load: id => stored[id]?.apiKey,
        save: (id, key) => {
          stored[id] = key;
        },
      };
      {
        const { app, server } = await openAssistant({ gateway: 'url-only', keyStore: store });
        await ask(app, 'Which agents does this project have?', 'This project has 2 agents: Support and Publisher.');
        expect(server.gatewayKeys.created).toHaveLength(0);
        expect(server.gatewayCalls.at(-1)!.authorization).toBe('Bearer gateway-key');
        app.unmount();
        apps.length = 0;
        await server.close();
      }
      // An empty store receives the created key.
      delete stored[projectId];
      const { app, server } = await openAssistant({ gateway: 'url-only', keyStore: store });
      await ask(app, 'Which agents does this project have?', 'This project has 2 agents: Support and Publisher.');
      expect(server.gatewayKeys.created).toHaveLength(1);
      expect(stored[projectId]).toEqual({ keyId: 'wk-1', apiKey: 'created-gateway-key-1' });
    }));

  it('keeps the setup state when creating a key fails, without calling the Gateway', async () =>
    withoutEnvKey(async () => {
      const { app, server } = await openAssistant({ gateway: 'url-only' });
      server.gatewayKeys.failNextCreate = 403;
      await ask(app, 'Which agents does this project have?', /MASTRA_GATEWAY_API_KEY/);
      expect(frame(app)).toContain('Setup needed');
      expect(frame(app)).toContain('creating one failed');
      expect(server.gatewayKeys.created).toHaveLength(0);
      expect(server.gatewayCalls).toHaveLength(0);
    }));

  describe('delegating to managed agents', () => {
    const messagesIn = async (server: Awaited<ReturnType<typeof startTestPlatform>>, threadId: string) => {
      const agent = await server.platform.getProject(projectId).getAgent('support');
      const { messages } = await agent.listMessages(threadId, { resourceId });
      return JSON.stringify(messages);
    };

    it('hands an agent a task in a new thread of yours after asking, and Ctrl+O opens that thread', async () => {
      const { app, server } = await openAssistant();
      await ask(app, 'delegate to support: Summarize the refund backlog.', 'Allow?');
      expect(frame(app)).toContain('delegate_task');
      expect(frame(app)).toContain('Send agent "Support" (support) this task in a new thread');

      await press(app, 'y', 'Delegated; the agent is working on it.');
      const threadId = /Support has the task · Ctrl\+O opens thread (delegation-[\w-]+)/.exec(frame(app))?.[1];
      expect(threadId).toBeDefined();
      // The agent got the task, under the signed-in person's resource, and answered it.
      await see(app, async () => {
        const wire = await messagesIn(server, threadId!);
        expect(wire).toContain('Summarize the refund backlog.');
        expect(wire).toContain(reply);
      });

      await press(app, '\x0f', 'Summarize the refund backlog.');
      expect(frame(app)).toContain('▸ Agents');
      await see(app, () => expect(frame(app)).toContain(reply));
    });

    it("lists the delegated thread even when the agent's thread list was loaded before it", async () => {
      const { app } = await openAssistant();
      // Support is open, with its threads read before the delegation exists.
      await press(app, '\x01', '▸ Support');
      await press(app, '\r', '0 threads');
      await press(app, '\x0b', 'Go to');
      await press(app, 'Workstation', 'Workstation');
      await press(app, '\r', 'Ask about agents');

      await ask(app, 'delegate to support: Triage the inbox.', 'Allow?');
      await press(app, 'y', 'Delegated; the agent is working on it.');
      await press(app, '\x0f', 'Triage the inbox.');
      await see(app, () => expect(frame(app)).toContain('1 thread'));
    });

    it('continues a named thread, and declining sends nothing', async () => {
      const { app, server } = await openAssistant();
      await ask(app, 'delegate to support: Close out invoice 88. in thread refunds-1', 'Allow?');
      expect(frame(app)).toContain('this task in thread refunds-1');

      await press(app, 'n', 'Understood — I left it unchanged.');
      expect(await messagesIn(server, 'refunds-1').catch(() => '')).not.toContain('Close out invoice 88.');
      // No delegation went through, so there is no thread to open.
      app.stdin.write('\x0f');
      expect(frame(app)).toContain('▸ Workstation');
    });

    it('signals a thread the agent already has, keeping the note for its next turn', async () => {
      const { app, server } = await openAssistant();
      await ask(app, 'delegate to support: Watch the refund queue.', 'Allow?');
      await press(app, 'y', 'Delegated; the agent is working on it.');
      const threadId = /Support has the task · Ctrl\+O opens thread (delegation-[\w-]+)/.exec(frame(app))![1]!;
      await see(app, async () => expect(await messagesIn(server, threadId)).toContain(reply));

      await ask(app, `signal support in ${threadId}: The customer paid.`, 'Allow?');
      expect(frame(app)).toContain('an idle thread keeps it for the next turn');
      await press(app, 'y', 'Signal sent.');
      await see(app, async () => expect(await messagesIn(server, threadId)).toContain('The customer paid.'));
    });
  });

  describe('coding tasks', { timeout: 60_000 }, () => {
    async function openWithRepo(scenario: string) {
      const opened = await openAssistant();
      opened.server.sandboxes.state.scenario = scenario;
      opened.server.sandboxes.createRepo('demo', { 'src/sum.ts': 'export const sum = (a, b) => a - b;\n' });
      const repo = `${process.env.MASTRA_WORKSPACE_PROXY_URL}/git/demo`;
      return { ...opened, repo };
    }

    it('asks before starting, then answers the edit Mastra Code asks for in the same thread', async () => {
      const { app, server, repo } = await openWithRepo('approval');

      await ask(app, `code: write the fix repo ${repo}`, 'Allow?');
      expect(frame(app)).toContain('start_coding_task');
      // The card names the sandbox and the approval mode (it wraps with the pane's width).
      expect(frame(app)).toContain("in the project's coding sandbox");
      expect(frame(app)).toContain('before each edit and command');
      // Nothing exists in the Platform until it's approved.
      expect(server.sandboxes.ids()).toHaveLength(0);

      // Approved: the sandbox comes up, the repo is cloned, and the run's own approval arrives.
      await press(app, 'y', 'Mastra Code wants to run write_file in the coding sandbox', SANDBOX_STEP_MS);
      expect(frame(app)).toContain('Mastra Code is working on it in the coding sandbox.');
      expect(frame(app)).toContain('● Approval required');
      expect(frame(app)).toMatch(/Mastra Code · run \w{8} · asks before each edit and command/);
      const [sandboxId] = server.sandboxes.ids();
      const fix = `${server.sandboxes.home(sandboxId!)}/workspace/demo/fix.txt`;
      expect(existsSync(fix)).toBe(false);

      await press(app, 'y', /Run \w{8} finished\./, SANDBOX_STEP_MS);
      expect(readFileSync(fix, 'utf8')).toBe('fixed\n');
      expect(frame(app)).toContain('Wrote the fix.');
      expect(frame(app)).toContain('● Ready');

      // Operator reports the run from what it recorded.
      await ask(app, 'How did the coding run go?', 'Coding runs: Wrote the fix.');
    });

    it('declining the run’s edit leaves the repository untouched', async () => {
      const { app, server, repo } = await openWithRepo('approval');

      await ask(app, `code: write the fix repo ${repo}`, 'Allow?');
      await press(app, 'y', 'Mastra Code wants to run write_file', SANDBOX_STEP_MS);
      await press(app, 'n', /Run \w{8} finished\./, SANDBOX_STEP_MS);
      expect(frame(app)).toContain('Declined');
      expect(frame(app)).toContain('Left it alone.');
      const [sandboxId] = server.sandboxes.ids();
      expect(existsSync(`${server.sandboxes.home(sandboxId!)}/workspace/demo/fix.txt`)).toBe(false);
    });

    it('says that approving a subagent lets it run its own tools', async () => {
      const { app, repo } = await openWithRepo('approval-subagent');

      await ask(app, `code: write the fix repo ${repo}`, 'Allow?');
      await press(app, 'y', 'Mastra Code wants to run subagent', SANDBOX_STEP_MS);
      expect(frame(app)).toContain('; the subagent then edits and runs');
      expect(frame(app)).toContain('commands without asking');
      await press(app, 'n', /Run \w{8} finished\./, SANDBOX_STEP_MS);
    });

    it('queues approvals: Operator’s own waits behind the coding run’s, answered oldest first', async () => {
      const { app, server, repo } = await openWithRepo('approval');

      await ask(app, `code: write the fix repo ${repo}`, 'Allow?');
      await press(app, 'y', 'Mastra Code wants to run write_file', SANDBOX_STEP_MS);
      // Asking Operator for a change while the run waits queues a second approval.
      await ask(app, 'Set the Support agent description to "Queued"', '1 more waiting');
      expect(frame(app)).toContain('Mastra Code wants to run write_file');

      await press(app, 'y', 'Change description of agent "Support"');
      expect(frame(app)).not.toContain('more waiting');
      await press(app, 'n', 'Understood — I left it unchanged.');
      await see(app, () => expect(frame(app)).toMatch(/Run \w{8} finished\./), SANDBOX_STEP_MS);
      const [sandboxId] = server.sandboxes.ids();
      expect(readFileSync(`${server.sandboxes.home(sandboxId!)}/workspace/demo/fix.txt`, 'utf8')).toBe('fixed\n');
      expect(server.agentConfig.patches()).toHaveLength(0);
    });

    it('declining the run itself creates nothing', async () => {
      const { app, server, repo } = await openWithRepo('happy');

      await ask(app, `code: fix it repo ${repo}`, 'Allow?');
      await press(app, 'n', 'Understood — I left it unchanged.', SANDBOX_STEP_MS);
      expect(server.sandboxes.ids()).toHaveLength(0);
      expect(server.sandboxes.state.creates).toHaveLength(0);
    });

    it('Esc stops a running coding task and everything it started', async () => {
      const { app, server } = await openWithRepo('hang');

      await ask(app, 'code: think forever autonomously', 'Allow?');
      expect(frame(app)).toContain('approving every tool');
      await press(app, 'y', '● Coding', SANDBOX_STEP_MS);
      expect(frame(app)).toMatch(/coding\s+\d+s · Esc to stop/);
      expect(frame(app)).toContain('Esc stop coding · Ctrl+R refresh');
      expect(frame(app)).toContain('approving its own tools, inside the sandbox');
      const [sandboxId] = server.sandboxes.ids();
      const pidFile = `${server.sandboxes.home(sandboxId!)}/child.pid`;
      await see(app, () => expect(existsSync(pidFile)).toBe(true), SANDBOX_STEP_MS);
      const child = Number(readFileSync(pidFile, 'utf8'));

      await press(app, keys.escape, /Stopped run \w{8}\. Changes it finished stay in the sandbox\./, SANDBOX_STEP_MS);
      expect(frame(app)).toContain('● Ready');
      expect(() => process.kill(child, 0)).toThrow();
      // Esc with nothing running goes back to the rail, as before.
      await press(app, keys.escape, '↑↓ move');
    });

    it('quitting stops the coding run before the app is done', async () => {
      const { app, server } = await openWithRepo('hang');

      await ask(app, 'code: think forever autonomously', 'Allow?');
      await press(app, 'y', '● Coding', SANDBOX_STEP_MS);
      const [sandboxId] = server.sandboxes.ids();
      const pidFile = `${server.sandboxes.home(sandboxId!)}/child.pid`;
      await see(app, () => expect(existsSync(pidFile)).toBe(true), SANDBOX_STEP_MS);
      const child = Number(readFileSync(pidFile, 'utf8'));

      app.unmount();
      await app.done;
      expect(() => process.kill(child, 0)).toThrow();
    });

    it('a quit whose stop can’t be confirmed says so and stops following the run', async () => {
      const { app, server } = await openWithRepo('hang');

      await ask(app, 'code: think forever autonomously', 'Allow?');
      await press(app, 'y', '● Coding', SANDBOX_STEP_MS);
      const [sandboxId] = server.sandboxes.ids();
      const pidFile = `${server.sandboxes.home(sandboxId!)}/child.pid`;
      await see(app, () => expect(existsSync(pidFile)).toBe(true), SANDBOX_STEP_MS);
      server.sandboxes.state.failKill = true;
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        app.unmount();
        await app.done;
        expect(stderr.mock.calls.map(([text]) => String(text)).join('')).toMatch(
          /^Couldn't stop Mastra Code \(process \d+\); it may still be running in the sandbox\.\n$/,
        );
      } finally {
        stderr.mockRestore();
      }
      // Nothing keeps reading a run no screen shows.
      const execs = server.sandboxes.state.execs.length;
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(server.sandboxes.state.execs.length).toBe(execs);
      expect(() => process.kill(Number(readFileSync(pidFile, 'utf8')), 0)).not.toThrow();
      server.sandboxes.destroy(sandboxId!);
    });

    it('never shows the Gateway key the run was given, nor sends it back to the model', async () => {
      const { app, server } = await openWithRepo('leak');

      await ask(app, 'code: print your environment autonomously', 'Allow?');
      await press(app, 'y', /Run \w{8} finished\./, SANDBOX_STEP_MS);
      await ask(app, 'How did the coding run go?', 'Coding runs:');
      expect(frame(app)).toContain('key=[redacted]');
      // The fixture runner printed the real injected key; it reaches neither the screen nor the wire.
      const key = server.assistantGateway.gatewayApiKey;
      expect(frame(app)).not.toContain(key);
      for (const call of server.gatewayCalls) expect(call.wire).not.toContain(key);
      // The runner itself did get it, through the run's environment only.
      const launch = server.sandboxes.state.execs.find(exec => exec.env?.MASTRA_GATEWAY_API_KEY);
      expect(launch?.env?.MASTRA_GATEWAY_API_KEY).toBe(key);
      expect(launch?.command).not.toContain(key);
    });

    it('reports a repository it cannot reach instead of starting', async () => {
      const { app, server } = await openWithRepo('happy');

      await ask(app, `code: fix it repo ${process.env.MASTRA_WORKSPACE_PROXY_URL}/git/missing`, 'Allow?');
      await press(app, 'y', 'The coding run did not start; see the reason above.', SANDBOX_STEP_MS);
      expect(frame(app)).toContain('not_found');
      // The setup notice is gone once setup is.
      expect(frame(app)).not.toMatch(/Preparing the coding sandbox|Fetching/);
      expect(server.sandboxes.state.execs.some(exec => exec.env?.MASTRA_GATEWAY_API_KEY)).toBe(false);
    });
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
