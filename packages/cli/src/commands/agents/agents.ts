import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import { createInterface } from 'node:readline';
import { noopLogger } from '@mastra/core/logger';
import type { PlatformAgent } from '@mastra/platform';
import type { Command } from 'commander';
import pc from 'picocolors';
import { isInteractive } from '../../utils/interactive.js';
import { collect } from '../api/index.js';
import {
  confirmDelete,
  options,
  platformCommand,
  print,
  projectClient,
  shellQuote,
  table,
} from '../platform/shared.js';
import { wrapAction } from '../utils.js';
import { registerAgentTeamsCommands } from './teams.js';

export function registerAgentsCommand(program: Command) {
  const agents = platformCommand(program, 'agents', 'Create and run managed agents on Mastra Platform');

  agents
    .command('setup')
    .description('Set the project up to run managed agents')
    .action(
      wrapAction(async (_opts, command: Command) => {
        const opts = options(command);
        const platform = await projectClient(opts);
        await platform.setupAgents();
        print(
          opts,
          { projectId: platform.projectId, status: 'ready' },
          () => `${pc.green('Managed agents are ready in')} ${platform.projectId}`,
        );
      }),
    );

  agents
    .command('list')
    .description("List the project's managed agents")
    .action(
      wrapAction(async (_opts, command: Command) => {
        const opts = options(command);
        const records = await (await projectClient(opts)).listAgents();
        const rows = Object.entries(records).map(([id, agent]) => ({ id, name: agent.name }));
        print(opts, rows, () => table(rows, ['id', 'name']));
      }),
    );

  agents
    .command('create')
    .description('Create a managed agent, setting the project up for managed agents first if needed')
    .requiredOption('--name <name>', 'Agent name')
    .requiredOption('--instructions <text>', 'System instructions')
    .option('--description <text>', 'Agent description')
    .option('--model <provider/model>', 'Gateway model, e.g. openai/gpt-5-mini')
    .option('--connection <id>', 'Connect connection whose tools the agent can use (repeatable)', collect, [])
    .option('--skill <id>', 'Stored skill to attach (repeatable)', collect, [])
    .option('--builtin-tool <id>', 'Built-in Platform tool to enable, e.g. list_agents (repeatable)', collect, [])
    .option('--no-code-mode', "Don't expose the agent's tools through code mode")
    .action(
      wrapAction(async (_opts, command: Command) => {
        const opts = options<AgentFlags & { name: string; instructions: string }>(command);
        const platform = await projectClient(opts);
        if ((await platform.agentsSetupStatus()) !== 'ready') {
          if (!opts.json) console.info(pc.dim(`Setting up managed agents for ${platform.projectId}...`));
          await platform.setupAgents();
        }
        const agent = await platform.createAgent({
          name: opts.name,
          instructions: opts.instructions,
          // `--no-code-mode` alone makes commander default codeMode to true; only send a change.
          ...agentInput({ ...opts, codeMode: opts.codeMode === false ? false : undefined }),
        });
        print(opts, { id: agent.id, name: opts.name }, () => `${pc.green('Created agent')} ${opts.name} (${agent.id})`);
      }),
    );

  agents
    .command('show <agentId>')
    .description("Show a managed agent's configuration: model, instructions and tools")
    .action(
      wrapAction(async (agentId: string, _opts, command: Command) => {
        const opts = options(command);
        const details = await (await (await projectClient(opts)).getAgent(agentId)).details();
        print(opts, { ...details, id: agentId }, () => {
          const model = details.provider ? `${details.provider}/${details.modelId}` : details.modelId;
          const tools = Object.keys(details.tools ?? {});
          return [
            `${pc.bold(details.name)} (${agentId})`,
            ...(details.description ? [details.description] : []),
            `${pc.dim('Model:')} ${model ?? '-'}`,
            `${pc.dim('Tools:')} ${tools.length ? tools.join(', ') : '-'}`,
            '',
            typeof details.instructions === 'string' ? details.instructions : JSON.stringify(details.instructions),
          ].join('\n');
        });
      }),
    );

  agents
    .command('update <agentId>')
    .description('Update a managed agent and publish a new version. Only the options you pass change')
    .option('--name <name>', 'Agent name')
    .option('--instructions <text>', 'System instructions')
    .option('--description <text>', 'Agent description')
    .option('--model <provider/model>', 'Gateway model, e.g. openai/gpt-5-mini')
    .option('--connection <id>', 'Replace the Connect connections with these (repeatable)', collect, [])
    .option('--skill <id>', 'Replace the stored skills with these (repeatable)', collect, [])
    .option('--builtin-tool <id>', 'Replace the built-in Platform tools with these (repeatable)', collect, [])
    .option('--code-mode', "Expose the agent's tools through code mode")
    .option('--no-code-mode', "Don't expose the agent's tools through code mode")
    .action(
      wrapAction(async (agentId: string, _opts, command: Command) => {
        const opts = options<AgentFlags & { name?: string; instructions?: string }>(command);
        const input = {
          ...(opts.name !== undefined ? { name: opts.name } : {}),
          ...(opts.instructions !== undefined ? { instructions: opts.instructions } : {}),
          ...agentInput(opts),
        };
        if (Object.keys(input).length === 0) throw new Error('Pass at least one option to change');
        const record = await (await (await projectClient(opts)).getAgent(agentId)).update(input);
        print(opts, record, () => `${pc.green('Updated agent')} ${record.name} (${agentId})`);
      }),
    );

  agents
    .command('delete <agentId>')
    .description('Delete a managed agent')
    .option('-y, --yes', 'Delete without asking to confirm')
    .action(
      wrapAction(async (agentId: string, _opts, command: Command) => {
        const opts = options<{ yes?: boolean }>(command);
        if (!(await confirmDelete(opts, `agent ${agentId} and its stored files`))) return;
        await (await (await projectClient(opts)).getAgent(agentId)).delete();
        print(opts, { id: agentId, deleted: true }, () => `${pc.green('Deleted agent')} ${agentId}`);
      }),
    );

  agents
    .command('threads <agentId>')
    .description("List an end user's conversation threads with a managed agent, most recent first")
    .requiredOption('--resource <id>', 'End user whose threads to list')
    .action(
      wrapAction(async (agentId: string, _opts, command: Command) => {
        const opts = options<{ resource: string }>(command);
        const agent = await (await projectClient(opts)).getAgent(agentId);
        const { threads } = await agent.listThreads({ resourceId: opts.resource });
        print(opts, threads, () => table(threads, ['id', 'title', 'updatedAt']));
      }),
    );

  agents
    .command('messages <agentId> <threadId>')
    .description("Show the messages in an end user's thread with a managed agent")
    .requiredOption('--resource <id>', 'End user the thread belongs to')
    .action(
      wrapAction(async (agentId: string, threadId: string, _opts, command: Command) => {
        const opts = options<{ resource: string }>(command);
        const agent = await (await projectClient(opts)).getAgent(agentId);
        const { messages } = await agent.listMessages(threadId, { resourceId: opts.resource });
        print(opts, messages, () =>
          messages.length
            ? messages
                // The thread also stores the Platform's own `signal` messages; show the conversation.
                .filter(message => message.role === 'user' || message.role === 'assistant')
                .map(message => {
                  const text = (message.content.parts ?? [])
                    .flatMap(part => (part.type === 'text' ? [part.text] : []))
                    .join('');
                  return `${pc.bold(message.role)}: ${text}`;
                })
                .join('\n\n')
            : pc.dim('None.'),
        );
      }),
    );

  agents
    .command('run <agentId> <message>')
    .description('Send a message to a managed agent and stream its reply')
    .requiredOption('--resource <id>', 'End user the agent acts for')
    .option('--thread <id>', 'Conversation thread to continue or start')
    .action(
      wrapAction(async (agentId: string, message: string, _opts, command: Command) => {
        const opts = options<{ resource: string; thread?: string }>(command);
        const agent = await (await projectClient(opts)).getAgent(agentId);
        const text = await streamReply(agent, message, opts.resource, opts.thread, !opts.json);
        if (opts.json) console.info(JSON.stringify({ agentId, text }, null, 2));
        else process.stdout.write('\n');
      }),
    );

  agents
    .command('chat <agentId>')
    .description(
      'Chat with a managed agent: each line you type is a message, and the conversation is kept in one thread',
    )
    .option('--resource <id>', 'End user the agent acts for (defaults to your OS user name)')
    .option('--thread <id>', 'Conversation thread to continue (defaults to a new thread)')
    .action(
      wrapAction(async (agentId: string, _opts, command: Command) => {
        const opts = options<{ resource?: string; thread?: string }>(command);
        const resource = opts.resource ?? `cli-${userInfo().username}`;
        const thread = opts.thread ?? randomUUID();
        const agent = await (await projectClient(opts)).getAgent(agentId);

        // Only the replies go to stdout, so piped output (scripts, CI) is just the conversation; the
        // banner and resume command go to stderr.
        console.error(
          pc.dim(`Chatting with ${agentId} as ${resource} in thread ${thread}. Type /exit or press Ctrl+D to leave.`),
        );
        // Show a prompt only to a person at a terminal, never into redirected output.
        const interactive = isInteractive();
        const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: interactive });
        let closed = false;
        rl.on('close', () => (closed = true));
        const prompt = () => {
          if (!interactive || closed) return;
          rl.setPrompt(pc.cyan('› '));
          rl.prompt();
        };
        prompt();
        for await (const line of rl) {
          const message = line.trim();
          if (message === '/exit') break;
          if (message) {
            await streamReply(agent, message, resource, thread, true);
            process.stdout.write('\n\n');
          }
          prompt();
        }
        rl.close();
        const resume = [
          'mastra',
          'agents',
          'chat',
          agentId,
          ...(opts.org ? ['--org', opts.org] : []),
          ...(opts.project ? ['--project', opts.project] : []),
          '--resource',
          resource,
          '--thread',
          thread,
        ];
        console.error(pc.dim(`\nContinue later: ${resume.map(shellQuote).join(' ')}`));
      }),
    );

  registerAgentTeamsCommands(agents);
  return agents;
}

interface AgentFlags {
  description?: string;
  model?: string;
  connection: string[];
  skill: string[];
  builtinTool: string[];
  codeMode?: boolean;
}

/** The agent fields set by flags shared between `create` and `update`. */
function agentInput(opts: AgentFlags) {
  return {
    ...(opts.description !== undefined ? { description: opts.description } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.connection.length ? { connectionIds: opts.connection } : {}),
    ...(opts.skill.length ? { skillIds: opts.skill } : {}),
    ...(opts.builtinTool.length ? { builtinTools: opts.builtinTool } : {}),
    ...(opts.codeMode !== undefined ? { codeMode: opts.codeMode } : {}),
  };
}

/** Streams one reply, saving the exchange to `thread` when given, and returns its text. */
async function streamReply(
  agent: PlatformAgent,
  message: string,
  resource: string,
  thread: string | undefined,
  write: boolean,
): Promise<string> {
  // A failed run rejects and the CLI prints that error; the agent's own log of it would repeat it.
  agent.__setLogger(noopLogger);
  const response = await agent.stream(message, {
    resourceId: resource,
    ...(thread ? { memory: { thread, resource } } : {}),
  });
  let text = '';
  for await (const delta of response.textStream) {
    text += delta;
    if (write) process.stdout.write(delta);
  }
  return text;
}
