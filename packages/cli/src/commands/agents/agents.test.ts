import { stripVTControlCharacters as plain } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mastraCli, startPlatformApi } from '../platform/__fixtures__/platform-api.js';

let platform: Awaited<ReturnType<typeof startPlatformApi>>;
let cli: Awaited<ReturnType<typeof mastraCli>>;

beforeAll(async () => {
  platform = await startPlatformApi();
});
afterAll(() => platform.close());
afterEach(() => cli?.cleanup());

beforeEach(async () => {
  cli = await mastraCli(platform.url);
  cli.env.MASTRA_PROJECT_ID = (await cli.json<{ id: string }>(['projects', 'create', 'Support Desk'])).id;
}, 60_000);

describe('mastra agents', () => {
  it('creates an agent in a new project and streams its reply to an end user', async () => {
    const agent = await cli.json<{ id: string }>([
      'agents',
      'create',
      '--name',
      'Support',
      '--instructions',
      'Answer billing questions.',
    ]);
    expect((await cli.json<{ name: string }[]>(['agents', 'list'])).map(a => a.name)).toEqual(['Support']);

    const run = await cli.run(['agents', 'run', agent.id, 'Where is my invoice?', '--resource', 'user-1']);
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout).toBe('Support here. You asked: Where is my invoice?');
  }, 120_000);

  it('chats with an agent over several turns in one remembered thread', async () => {
    const agent = await cli.json<{ id: string }>(['agents', 'create', '--name', 'Support', '--instructions', 'Hi']);

    const chat = await cli.run(
      ['agents', 'chat', agent.id, '--resource', 'user-1'],
      {},
      'Where is my invoice?\n\nIt was for March\n/exit\nnever sent\n',
    );
    expect(chat.exitCode, chat.stderr).toBe(0);
    // Piped, stdout holds only the replies.
    expect(chat.stdout.trim().split('\n\n')).toEqual([
      'Support here. You asked: Where is my invoice?',
      'Support here. You asked: It was for March (earlier you said: Where is my invoice?)',
    ]);

    const history = [...platform.threads.values()].at(-1)!;
    const thread = history.id;
    expect(history).toMatchObject({ resource: 'user-1', messages: ['Where is my invoice?', 'It was for March'] });

    // The printed resume command continues the same conversation.
    expect(chat.stderr).toContain(`mastra agents chat ${agent.id} --resource user-1 --thread ${thread}`);
    const resumed = await cli.run(
      ['agents', 'chat', agent.id, '--resource', 'user-1', '--thread', thread],
      {},
      'Thanks',
    );
    expect(resumed.stdout).toContain('(earlier you said: It was for March)');
  }, 120_000);

  it('ends the chat when input ends', async () => {
    const agent = await cli.json<{ id: string }>(['agents', 'create', '--name', 'Support', '--instructions', 'Hi']);
    const chat = await cli.run(['agents', 'chat', agent.id, '--resource', 'user-1'], {}, 'Hello');
    expect(chat.exitCode, chat.stderr).toBe(0);
    expect(chat.stdout).toContain('You asked: Hello');
  }, 120_000);

  it('writes only the replies to redirected stdout when typed at a terminal', async () => {
    const agent = await cli.json<{ id: string }>(['agents', 'create', '--name', 'Support', '--instructions', 'Hi']);
    const chat = await cli.runAtTerminalWithRedirectedStdout(
      ['agents', 'chat', agent.id, '--resource', 'user-1'],
      'Hello\n/exit\n',
    );
    expect(chat.exitCode).toBe(0);
    expect(chat.stdout).toBe('Support here. You asked: Hello\n\n');
  }, 120_000);

  it('prints a resume command that works outside a linked project', async () => {
    const projectId = cli.env.MASTRA_PROJECT_ID!;
    const agent = await cli.json<{ id: string }>(['agents', 'create', '--name', 'Support', '--instructions', 'Hi']);
    delete cli.env.MASTRA_PROJECT_ID;

    const chat = await cli.run(
      ['agents', 'chat', agent.id, '--project', projectId, '--resource', 'Jane Doe'],
      {},
      'It was for March\n',
    );
    expect(chat.exitCode, chat.stderr).toBe(0);
    const resume = plain(chat.stderr).match(/Continue later: (.+)/)?.[1];
    expect(resume).toContain(`--project ${projectId} --resource 'Jane Doe' --thread `);

    const resumed = await cli.shell(resume!, 'Thanks\n');
    expect(resumed.exitCode, resumed.stderr).toBe(0);
    expect(resumed.stdout).toContain('(earlier you said: It was for March)');
  }, 120_000);

  it('sets every agent option from flags', async () => {
    const agent = await cli.json<{ id: string }>([
      'agents',
      'create',
      '--name',
      'Support',
      '--instructions',
      'Hi',
      '--description',
      'Billing help',
      '--model',
      'openai/gpt-5-mini',
      '--connection',
      'conn_1',
      '--connection',
      'conn_2',
      '--skill',
      'skill_1',
      '--builtin-tool',
      'list_agents',
      '--no-code-mode',
    ]);
    expect(platform.agents.get(agent.id)).toMatchObject({
      description: 'Billing help',
      model: { provider: 'mastra', name: 'openai/gpt-5-mini' },
      connectionIds: ['conn_1', 'conn_2'],
      skillIds: ['skill_1'],
      builtinTools: ['list_agents'],
      codeMode: false,
    });
  }, 120_000);

  it("shows an agent's configuration and updates only the options passed", async () => {
    const agent = await cli.json<{ id: string }>(['agents', 'create', '--name', 'Support', '--instructions', 'Hi']);

    const shown = await cli.run(['agents', 'show', agent.id]);
    expect(shown.exitCode, shown.stderr).toBe(0);
    expect(plain(shown.stdout)).toContain('Model: mastra/openai/gpt-5-mini');
    expect(plain(shown.stdout)).toContain('Tools: list_agents');

    await cli.json([
      'agents',
      'update',
      agent.id,
      '--model',
      'anthropic/claude-sonnet-4-5',
      '--description',
      'Billing',
    ]);
    expect(platform.agents.get(agent.id)).toMatchObject({
      name: 'Support',
      instructions: 'Hi',
      description: 'Billing',
      model: { provider: 'mastra', name: 'anthropic/claude-sonnet-4-5' },
    });
    expect(platform.agents.get(agent.id)).not.toHaveProperty('codeMode');
    expect(await cli.json(['agents', 'show', agent.id])).toMatchObject({
      id: agent.id,
      description: 'Billing',
      modelId: 'anthropic/claude-sonnet-4-5',
    });

    await cli.json(['agents', 'update', agent.id, '--no-code-mode']);
    expect(platform.agents.get(agent.id)).toMatchObject({ codeMode: false, description: 'Billing' });

    const empty = await cli.run(['agents', 'update', agent.id]);
    expect(empty.exitCode).toBe(1);
    expect(empty.stderr).toContain('Pass at least one option to change');
  }, 120_000);

  it("lists an end user's threads and reads one back", async () => {
    const agent = await cli.json<{ id: string }>(['agents', 'create', '--name', 'Support', '--instructions', 'Hi']);
    for (const [thread, resource, message] of [
      ['t-march', 'user-1', 'Where is my March invoice?'],
      ['t-april', 'user-1', 'And April?'],
      ['t-other', 'user-2', 'Not yours'],
    ]) {
      await cli.run(['agents', 'run', agent.id, message!, '--resource', resource!, '--thread', thread!]);
    }

    const threads = await cli.json<{ id: string }[]>(['agents', 'threads', agent.id, '--resource', 'user-1']);
    expect(threads.map(t => t.id)).toEqual(['t-april', 't-march']);

    const messages = await cli.run(['agents', 'messages', agent.id, 't-march', '--resource', 'user-1']);
    expect(messages.exitCode, messages.stderr).toBe(0);
    expect(plain(messages.stdout)).toBe(
      'user: Where is my March invoice?\n\nassistant: Support here. You asked: Where is my March invoice?',
    );

    const foreign = await cli.run(['agents', 'messages', agent.id, 't-other', '--resource', 'user-1']);
    expect(foreign.exitCode).toBe(1);
    expect(foreign.stderr.trim()).toBe('Error: Thread not found (HTTP 404)');

    const json = await cli.json<{ role: string }[]>([
      'agents',
      'messages',
      agent.id,
      't-march',
      '--resource',
      'user-1',
    ]);
    expect(json.map(m => m.role)).toEqual(['user', 'signal', 'assistant']);
  }, 120_000);

  it('deletes an agent only with --yes when nobody can confirm', async () => {
    const agent = await cli.json<{ id: string }>(['agents', 'create', '--name', 'Temp', '--instructions', 'Hi']);
    const refused = await cli.run(['agents', 'delete', agent.id]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain(`Pass --yes to delete agent ${agent.id}`);
    expect(platform.agents.has(agent.id)).toBe(true);

    await cli.json(['agents', 'delete', agent.id, '--yes']);
    expect(await cli.json<unknown[]>(['agents', 'list'])).toEqual([]);
    expect(platform.agents.has(agent.id)).toBe(false);
  }, 120_000);

  it("prints the Platform's reason and exits non-zero when a request is refused", async () => {
    await cli.json(['agents', 'setup']);
    const result = await cli.run(['agents', 'run', 'agent_missing', 'Hello', '--resource', 'user-1']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Agent not found');
  }, 120_000);

  it('exits non-zero with the reason when a run fails partway through the reply', async () => {
    const agent = await cli.json<{ id: string }>(['agents', 'create', '--name', 'Support', '--instructions', 'Hi']);
    const result = await cli.run(['agents', 'run', agent.id, 'Are you overloaded?', '--resource', 'user-1']);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('Let me ');
    // Just the reason, once: not the agent's own log of the failure as well.
    expect(result.stderr.trim()).toBe('Error: Model provider overloaded');

    // The failed turn has no reply, and the next turn's reply stays with its own question.
    await cli.run(['agents', 'run', agent.id, 'Are you overloaded?', '--resource', 'user-1', '--thread', 't-1']);
    await cli.run(['agents', 'run', agent.id, 'Hello again', '--resource', 'user-1', '--thread', 't-1']);
    const messages = await cli.run(['agents', 'messages', agent.id, 't-1', '--resource', 'user-1']);
    expect(plain(messages.stdout)).toBe(
      'user: Are you overloaded?\n\nuser: Hello again\n\nassistant: Support here. You asked: Hello again (earlier you said: Are you overloaded?)',
    );
  }, 120_000);

  it('asks for a project when none is given, set or linked', async () => {
    delete cli.env.MASTRA_PROJECT_ID;
    const result = await cli.run(['agents', 'list']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('No project selected');
    expect(result.stderr).toContain('mastra projects create');
  }, 60_000);
});
