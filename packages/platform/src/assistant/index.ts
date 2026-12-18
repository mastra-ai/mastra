import { randomUUID } from 'node:crypto';
import { Agent } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import type { MastraProject } from '../mastra-platform';
import { MastraPlatformError } from '../provisioning/index';
import {
  DIAGNOSIS_LIMITS,
  compareRuns,
  failingRun,
  failureEvidence,
  findingFor,
  modelUse,
  rootOf,
  scoreView,
} from './diagnosis';
import { MAX_ROWS, MAX_TEXT, REDACTED, redactForModel } from './redact';

export { redactForModel };

/** The Workstation assistant can't run because its Gateway inference isn't configured. */
export class PlatformAssistantSetupError extends MastraPlatformError {
  constructor(message: string) {
    super(message, undefined, undefined);
  }
}

/** A change the assistant wants to make, described for the person to approve or decline. */
export interface WorkstationAssistantAction {
  /** The tool asking, e.g. `update_agent_config`. */
  tool: string;
  /** One sentence naming the exact change and its target. */
  summary: string;
  /** The redacted arguments the change would be made with. */
  details: Record<string, unknown>;
}

export interface WorkstationAssistantOptions {
  /**
   * Called before every change the assistant wants to make. Resolve `true` to let it proceed;
   * anything else returns a "declined" result to the model and nothing is written.
   */
  confirm: (action: WorkstationAssistantAction) => Promise<boolean>;
  /** Gateway base URL. Defaults to `MASTRA_GATEWAY_URL`, then the Gateway's public host. */
  gatewayUrl?: string;
  /** Gateway API key. Defaults to `MASTRA_GATEWAY_API_KEY`. Without one, construction throws {@link PlatformAssistantSetupError}. */
  gatewayApiKey?: string;
  /** Gateway model as `provider/model`. Defaults to `openai/gpt-5-mini`. */
  model?: string;
  /**
   * Where coding tasks run. With it the assistant gets `start_coding_task`, `list_coding_runs` and
   * `stop_coding_task`; starting and stopping ask through `confirm` like every other change.
   */
  coding?: WorkstationCodingHost;
  /**
   * The person's resource id, the one their own conversations with managed agents are kept under.
   * With it the assistant gets `delegate_task` and `signal_agent`, which write to agents' threads
   * under that resource after asking through `confirm`.
   */
  resourceId?: string;
}

/** A coding task as the person asked for it. */
export interface WorkstationCodingTask {
  /** What Mastra Code should do, in the person's words. */
  task: string;
  /** An HTTPS repository to clone or fetch first; without one the run works in the sandbox's workspace. */
  repoUrl?: string;
  /** Approve every tool without asking. Only when the person asked for it. */
  autonomous: boolean;
}

/**
 * Runs Mastra Code for the assistant. Results reach the model after redaction; a throw reaches it
 * as a failure with the error's message.
 */
export interface WorkstationCodingHost {
  /** Where runs happen, named in the approval, e.g. `sandbox mastra-workstation-coding`. */
  describe(): string;
  /** Starts a run and returns once it is running; the run reports itself as it goes. */
  start(task: WorkstationCodingTask): Promise<Record<string, unknown>>;
  /** The sandbox and the runs this session started, the active one first. */
  list(): Promise<Record<string, unknown>>;
  /** Stops the run in progress. */
  stop(): Promise<Record<string, unknown>>;
}

const DEFAULT_GATEWAY_URL = 'https://gateway-api.mastra.ai';
const DEFAULT_MODEL = 'openai/gpt-5-mini';
function page<T>(rows: T[], requested = 0): { rows: unknown[]; hasMore: boolean; total: number; page: number } {
  const start = requested * MAX_ROWS;
  return {
    rows: rows.slice(start, start + MAX_ROWS).map(redactForModel),
    hasMore: rows.length > start + MAX_ROWS,
    total: rows.length,
    page: requested,
  };
}

/** A failed operation as a tool result the model can explain, never a thrown run. */
function failure(error: unknown): { failed: true; message: string } {
  const message = error instanceof Error ? error.message : String(error);
  return { failed: true, message: String(redactForModel(message)) };
}

const pageInput = z.number().int().min(0).max(1000).default(0);
const id = z.string().trim().min(1).max(200);

const INSTRUCTIONS = `You are Operator, the Mastra Workstation's agent for one Platform project.
You answer questions about the project's agents, traces, infrastructure, knowledge, memory and
connections using your tools, and you make the changes the person asks for.
Keep answers short and concrete; name the IDs you acted on.`;

const PROJECT_TOOLS_INSTRUCTIONS = `Platform project tools read and change one Mastra Platform project: its agents, traces,
infrastructure, knowledge, memory and connections.
- Use them for facts about the project; never invent IDs, statuses or counts.
- Changes always go through their tool, which asks the person to approve first. If a change is
  declined, accept that and say so; never retry a declined change.
- Connection sign-in links must be shown to the person as text; you cannot open them.`;

const CODING_INSTRUCTIONS = `Coding: start_coding_task runs Mastra Code in this project's coding sandbox. It returns once
the run starts; the run shows its own progress and asks the person before each edit or command.
Pass repoUrl when the person names a repository. Set autonomous only when the person asked for the
run to proceed without asking. Use list_coding_runs to report how a run went.`;

const FLEET_INSTRUCTIONS = `Fleet: delegate_task hands a managed agent a task as a new turn in one of the person's threads
with it (a new thread unless the person names one) and returns the thread id; the agent works on
the Platform, so report the thread and don't wait for an answer. signal_agent sends a signal into a
thread the agent has with the person, or into one of its runs: a user-message by default, or
context (reactive with a tagName, notification, system-reminder). It reaches a run in progress, and
on an idle thread waits for the next turn unless the person asked to wake the agent.`;

const DIAGNOSIS_INSTRUCTIONS = `Debugging: to find out why an agent or workflow fails, list_failing_runs finds failed and
low-scored runs, inspect_failure reads one trace's evidence (failing spans and their errors, the
tool calls around them, slow spans, model usage, error logs, scores) with a one-line finding, and
compare_runs sets a failing run against a passing one to show the first step where they part.
When the person names a time window, such as the last 24 hours, pass it to list_failing_runs as
withinHours. The first error inspect_failure lists is where the run's failure leads; a failed span
off that path (onFailurePath false) is one the run went on past, not its cause. Build the
diagnosis only from what these return: cite span names and IDs, quote errors, and say plainly when
the evidence doesn't explain the failure instead of guessing at a cause.`;

/**
 * A prompt-driven assistant over this project's SDK surface. Its model runs through the project's
 * Mastra Gateway (OpenAI-compatible, key-authenticated); its tools run locally with the SDK's own
 * scope and transports. Reads are paginated and redacted; every mutation first asks the person
 * through {@link WorkstationAssistantOptions.confirm}.
 */
export class WorkstationAssistant {
  readonly agent: Agent;
  /** The Gateway model the assistant runs on, as `provider/model`. */
  readonly modelId: string;
  /** The Gateway base URL inference goes to, without a trailing slash. */
  readonly gatewayUrl: string;

  constructor(project: MastraProject, options: WorkstationAssistantOptions) {
    const gatewayApiKey = options.gatewayApiKey ?? process.env.MASTRA_GATEWAY_API_KEY;
    if (!gatewayApiKey) {
      throw new PlatformAssistantSetupError(
        'The assistant runs on the Mastra Gateway and needs a Gateway API key. ' +
          'Set MASTRA_GATEWAY_API_KEY (create a key on the project\u2019s Gateway page), then restart.',
      );
    }
    const gatewayUrl = (options.gatewayUrl ?? process.env.MASTRA_GATEWAY_URL ?? DEFAULT_GATEWAY_URL).replace(
      /\/+$/,
      '',
    );
    this.modelId = options.model ?? DEFAULT_MODEL;
    this.gatewayUrl = gatewayUrl;
    const { tools, instructions } = createWorkstationTools(project, options);

    this.agent = new Agent({
      id: 'workstation-assistant',
      name: 'Operator',
      instructions: [INSTRUCTIONS, instructions].join('\n\n'),
      // Not 'mastra': with MASTRA_GATEWAY_API_KEY in the environment the model router would match
      // that id to its built-in Gateway and drop the provider prefix (`openai/gpt-5-mini` would be
      // sent as `gpt-5-mini`). The explicit URL and key already point at the Gateway.
      model: {
        providerId: 'mastra-platform-gateway',
        modelId: this.modelId,
        url: `${gatewayUrl}/v1`,
        apiKey: gatewayApiKey,
      },
      tools,
    });
  }
}

/** What {@link createWorkstationTools} needs: who approves changes, and which tool groups to add. */
export type WorkstationToolsOptions = Pick<WorkstationAssistantOptions, 'confirm' | 'coding' | 'resourceId'>;

/**
 * Operator's tools over one project, for another agent to carry: reads (paginated and redacted),
 * changes that ask through `confirm` first, diagnosis, and, with their options, coding and fleet
 * tools. `instructions` says how to use them, for the carrying agent's prompt.
 */
export function createWorkstationTools(
  project: MastraProject,
  options: WorkstationToolsOptions,
): { tools: Record<string, ReturnType<typeof createTool>>; instructions: string } {
  const confirm = options.confirm;
  const guard: Guard = async (action, run) => {
    let approved = false;
    try {
      approved = (await confirm(action)) === true;
    } catch {
      approved = false;
    }
    if (!approved) return { declined: true, message: 'The person declined this change. Do not retry it.' };
    try {
      return await run();
    } catch (error) {
      return failure(error);
    }
  };

  const owned = (scope: 'me' | 'agent', agentId: string | undefined) => {
    if (scope === 'agent') {
      if (!agentId) throw new Error('agentId is required when scope is "agent"');
      return project.getAgentConnections(agentId);
    }
    return project.getUserConnections();
  };

  const tools = {
    list_agents: createTool({
      id: 'list_agents',
      description: "The project's managed agents: id, name, model and description.",
      inputSchema: z.object({}),
      execute: async () => {
        try {
          const agents = await project.listAgents();
          return page(
            Object.entries(agents).map(([agentId, agent]) => ({
              id: agentId,
              name: agent.name,
              description: agent.description ?? null,
            })),
          );
        } catch (error) {
          return failure(error);
        }
      },
    }),
    read_agent_config: createTool({
      id: 'read_agent_config',
      description:
        "One agent's stored configuration: name, description, instruction shape, model, attached connections, skills, built-in tools and code mode.",
      inputSchema: z.object({ agentId: id }),
      execute: async input => {
        try {
          const agent = await project.getAgent(input.agentId);
          const config = await agent.configuration.read();
          const instructions =
            typeof config.instructions === 'string'
              ? String(redactForModel(config.instructions))
              : `${config.instructions.length} stored blocks (edited block by block in the configuration editor)`;
          // Text masked or cut on its way here can't be rewritten without losing what was hidden.
          const whole = typeof config.instructions === 'string' && instructions === config.instructions;
          return {
            ...(redactForModel({
              name: config.name,
              description: config.description ?? null,
              model: config.model ?? null,
              connectionIds: config.connectionIds,
              usableConnectionIds: config.usableConnectionIds,
              skills: config.skills,
              builtinTools: config.builtinTools ?? null,
              codeMode: config.codeMode ?? null,
            }) as Record<string, unknown>),
            instructions,
            instructionsReadOnly: config.instructionsReadOnly === true,
            ...(typeof config.instructions === 'string' && !whole
              ? {
                  instructionsEditable: false,
                  instructionsNote: `Secrets in them are masked or they run past ${MAX_TEXT} characters, so update_agent_config won't rewrite them; the person edits them in the configuration editor.`,
                }
              : {}),
          };
        } catch (error) {
          return failure(error);
        }
      },
    }),
    update_agent_config: createTool({
      id: 'update_agent_config',
      description:
        'Change stored fields of a managed agent. The person must approve first. Plain-text instructions only: block instructions are edited in the configuration editor.',
      inputSchema: z.object({
        agentId: id,
        changes: z
          .object({
            name: z.string().trim().min(1).max(200).optional(),
            description: z.string().max(4000).optional(),
            instructions: z.string().max(20000).optional(),
            model: z.string().trim().min(1).max(200).optional(),
            connectionIds: z.array(id).max(100).optional(),
            skillIds: z.array(id).max(100).optional(),
            builtinTools: z.array(id).max(100).optional(),
            codeMode: z.boolean().optional(),
          })
          .refine(changes => Object.keys(changes).length > 0, 'changes must name at least one field'),
      }),
      execute: async input => {
        let agent;
        let baseline;
        try {
          agent = await project.getAgent(input.agentId);
          baseline = await agent.configuration.read();
        } catch (error) {
          return failure(error);
        }
        if (input.changes.instructions !== undefined && typeof baseline.instructions !== 'string') {
          return failure(
            new Error(
              `${baseline.name}'s instructions are stored as blocks; replacing them with plain text would lose prompt references. Edit them in the configuration editor.`,
            ),
          );
        }
        const stored = String(baseline.instructions);
        if (input.changes.instructions !== undefined && redactForModel(stored) !== stored) {
          // The model only ever saw these masked or cut short, so a rewrite would drop what it never read.
          return failure(
            new Error(
              `${baseline.name}'s instructions reach you with secrets masked or cut at ${MAX_TEXT} characters, so a rewrite would lose what was masked or cut. Leave instructions out of the change, or have the person edit them in the configuration editor.`,
            ),
          );
        }
        if (input.changes.instructions?.includes(REDACTED)) {
          return failure(
            new Error(
              `These instructions carry ${REDACTED}, the marker read tools leave where they masked a secret. Write the instructions without it, or have the person edit them in the configuration editor.`,
            ),
          );
        }
        const fields = Object.keys(input.changes).join(', ');
        return guard(
          {
            tool: 'update_agent_config',
            summary: `Change ${fields} of agent "${baseline.name}" (${input.agentId})`,
            details: redactForModel(input.changes) as Record<string, unknown>,
          },
          async () => {
            const result = await agent.configuration.update(baseline, input.changes);
            return { saved: result.changed, ...(result.runtimeWarning ? { warning: result.runtimeWarning } : {}) };
          },
        );
      },
    }),
    create_agent: createTool({
      id: 'create_agent',
      description:
        "Create a managed agent in this project. The person must approve first. Instructions are plain text; the model is a Gateway model as provider/model and defaults to the Platform's. Returns the new agent's id.",
      inputSchema: z.object({
        name: z.string().trim().min(1).max(200),
        instructions: z.string().trim().min(1).max(20000),
        description: z.string().max(4000).optional(),
        model: z.string().trim().min(1).max(200).optional(),
        connectionIds: z.array(id).max(100).optional(),
        skillIds: z.array(id).max(100).optional(),
        builtinTools: z.array(id).max(100).optional(),
        codeMode: z.boolean().optional(),
      }),
      execute: async input => {
        if (input.instructions.includes(REDACTED)) {
          return failure(
            new Error(
              `These instructions carry ${REDACTED}, the marker read tools leave where they masked a secret. Write the instructions without it.`,
            ),
          );
        }
        return guard(
          {
            tool: 'create_agent',
            summary: `Create agent "${input.name}"${input.model ? ` on ${input.model}` : ''} in this project`,
            details: redactForModel(input) as Record<string, unknown>,
          },
          async () => {
            const agent = await project.createAgent(input);
            return { created: true, agentId: agent.id, name: agent.name };
          },
        );
      },
    }),
    list_traces: createTool({
      id: 'list_traces',
      description: "The project's recent traces, optionally filtered to one deployment environment.",
      inputSchema: z.object({ environmentId: id.optional(), page: pageInput }),
      execute: async input => {
        try {
          const observability = await project.getObservability(
            input.environmentId ? { environmentId: input.environmentId } : {},
          );
          const result = await observability.listTraces({ page: input.page, perPage: MAX_ROWS });
          return {
            rows: result.items.map(trace =>
              redactForModel({
                traceId: trace.traceId,
                name: trace.name,
                status: trace.status,
                startedAt: trace.startedAt,
                durationMs: trace.durationMs ?? null,
              }),
            ),
            hasMore: result.hasMore,
            page: input.page,
          };
        } catch (error) {
          return failure(error);
        }
      },
    }),
    get_trace: createTool({
      id: 'get_trace',
      description: "One trace's spans: names, parents, timing, status and errors.",
      inputSchema: z.object({ traceId: id }),
      execute: async input => {
        try {
          const observability = await project.getObservability();
          const timeline = await observability.getTrace(input.traceId);
          return page(
            timeline.spans.map(span =>
              redactForModel({
                spanId: span.spanId,
                parentSpanId: span.parentSpanId ?? null,
                name: span.name,
                status: span.status,
                durationMs: span.durationMs ?? null,
                error: span.error ?? null,
              }),
            ),
          );
        } catch (error) {
          return failure(error);
        }
      },
    }),
    list_resources: createTool({
      id: 'list_resources',
      description:
        "The project's hosted resources by category. deploys, filesystems, sandboxes and browsers are environment-scoped and need environmentId.",
      inputSchema: z.object({
        category: z.enum([
          'environments',
          'deploys',
          'databases',
          'filesystems',
          'sandboxes',
          'browsers',
          'memory',
          'knowledge',
        ]),
        environmentId: id.optional(),
        page: pageInput,
      }),
      execute: async input => {
        const environment = (need: string) => {
          if (!input.environmentId) throw new Error(`environmentId is required to list ${need}`);
          return input.environmentId;
        };
        try {
          switch (input.category) {
            case 'environments':
              return page(
                (await project.environments.list()).map(row => ({ id: row.id, name: row.name, kind: row.kind })),
                input.page,
              );
            case 'deploys':
              return page(
                (await project.environments.listDeploys(environment('deploys'))).map(row => ({
                  id: row.id,
                  status: row.status,
                  createdAt: row.createdAt,
                })),
                input.page,
              );
            case 'databases':
              // Names and status only: connection details stay out of model context entirely.
              return page(
                (await project.databases.list()).map(row => ({
                  id: row.id,
                  name: row.name,
                  status: row.status,
                  environmentId: row.environmentId ?? null,
                })),
                input.page,
              );
            case 'filesystems':
              return page(
                (await project.filesystems.list(environment('filesystems'))).map(row => ({
                  id: row.id,
                  status: row.status,
                })),
                input.page,
              );
            case 'sandboxes': {
              const result = await project.sandboxes.listPage(environment('sandboxes'), { page: input.page + 1 });
              return {
                rows: result.sandboxes.map(row => redactForModel({ id: row.id, status: row.status })),
                hasMore: result.hasMore,
                page: input.page,
              };
            }
            case 'browsers': {
              const result = await project.browsers.listPage(environment('browsers'), { page: input.page + 1 });
              return {
                rows: result.browserSessions.map(row => redactForModel({ id: row.id, status: row.status })),
                hasMore: result.hasMore,
                page: input.page,
              };
            }
            case 'memory':
              return page(
                (await project.memoryInstances.list()).map(row => ({
                  id: row.id,
                  status: row.status,
                  environmentId: row.environmentId ?? null,
                })),
                input.page,
              );
            case 'knowledge':
              return page(
                (await project.knowledgeInstances.list()).map(row => ({ id: row.id, status: row.status })),
                input.page,
              );
          }
        } catch (error) {
          return failure(error);
        }
      },
    }),
    search_knowledge: createTool({
      id: 'search_knowledge',
      description:
        'Word search over a Knowledge instance\u2019s pages and notes, with provenance. Lexical only: no model or embedding calls.',
      inputSchema: z.object({ instanceId: id, query: z.string().trim().min(1).max(500) }),
      execute: async input => {
        try {
          const hits = await project
            .getKnowledgeInspection({ instanceId: input.instanceId })
            .search(input.query, { limit: MAX_ROWS });
          return page(hits);
        } catch (error) {
          return failure(error);
        }
      },
    }),
    list_memory_threads: createTool({
      id: 'list_memory_threads',
      description: "A Memory instance's conversation threads, optionally one resource's.",
      inputSchema: z.object({ instanceId: id, resourceId: id.optional(), page: pageInput }),
      execute: async input => {
        try {
          const result = await project.inspectMemory(input.instanceId).listThreads({
            resourceId: input.resourceId,
            page: input.page,
            perPage: MAX_ROWS,
          });
          return {
            rows: result.threads.map(thread =>
              redactForModel({
                id: thread.id,
                title: thread.title ?? null,
                resourceId: thread.resourceId,
                updatedAt: thread.updatedAt,
              }),
            ),
            hasMore: result.hasMore,
            page: input.page,
          };
        } catch (error) {
          return failure(error);
        }
      },
    }),
    list_memory_messages: createTool({
      id: 'list_memory_messages',
      description: "One memory thread's messages: role, time and a bounded text preview.",
      inputSchema: z.object({ instanceId: id, threadId: id, page: pageInput }),
      execute: async input => {
        try {
          const result = await project.inspectMemory(input.instanceId).listMessages(input.threadId, {
            page: input.page,
            perPage: MAX_ROWS,
          });
          return {
            rows: result.messages.map(message =>
              redactForModel({
                id: message.id,
                role: message.role,
                createdAt: message.createdAt,
                text: message.content,
              }),
            ),
            hasMore: result.hasMore,
            page: input.page,
          };
        } catch (error) {
          return failure(error);
        }
      },
    }),
    list_datasets: createTool({
      id: 'list_datasets',
      description: "The project's datasets, with each one's experiments when asked for one dataset.",
      inputSchema: z.object({ datasetId: id.optional(), page: pageInput }),
      execute: async input => {
        try {
          if (input.datasetId) {
            const dataset = await project.datasets.get({ id: input.datasetId });
            const { experiments, pagination } = await dataset.listExperiments({
              page: input.page,
              perPage: MAX_ROWS,
            });
            return {
              rows: experiments.map(row =>
                redactForModel({ id: row.id, status: row.status, createdAt: row.createdAt }),
              ),
              hasMore: pagination.hasMore,
              page: input.page,
            };
          }
          const { datasets, pagination } = await project.datasets.list({ page: input.page, perPage: MAX_ROWS });
          return {
            rows: datasets.map(row => redactForModel({ id: row.id, name: row.name })),
            hasMore: pagination.hasMore,
            page: input.page,
          };
        } catch (error) {
          return failure(error);
        }
      },
    }),
    list_connections: createTool({
      id: 'list_connections',
      description:
        'Connected accounts by owner: the whole project, the signed-in person (me), or one agent\u2019s own accounts.',
      inputSchema: z.object({ scope: z.enum(['project', 'me', 'agent']), agentId: id.optional() }),
      execute: async input => {
        try {
          if (input.scope === 'project') {
            const rows = (await project.connect.listConnections()).filter(row => !row.resourceId);
            return page(
              rows.map(row => ({
                id: row.id,
                integrationId: row.integrationId,
                status: row.status,
                account: row.accountLabel ?? null,
              })),
            );
          }
          const rows = await owned(input.scope, input.agentId).listConnections();
          return page(
            rows.map(row => ({
              id: row.id,
              integrationId: row.integrationId,
              status: row.status,
              account: row.accountLabel ?? null,
            })),
          );
        } catch (error) {
          return failure(error);
        }
      },
    }),
    connect_account: createTool({
      id: 'connect_account',
      description:
        'Start connecting a provider account for the project, the signed-in person, or one agent. Returns a sign-in link to show as text; the person finishes consent in their browser.',
      inputSchema: z.object({ scope: z.enum(['project', 'me', 'agent']), agentId: id.optional(), provider: id }),
      execute: async input =>
        guard(
          {
            tool: 'connect_account',
            summary: `Start a ${input.provider} connection for ${
              input.scope === 'agent'
                ? `agent ${input.agentId}`
                : input.scope === 'me'
                  ? 'the signed-in user'
                  : 'the whole project'
            }`,
            details: {
              scope: input.scope,
              provider: input.provider,
              ...(input.agentId ? { agentId: input.agentId } : {}),
            },
          },
          async () => {
            if (input.scope === 'project') {
              const session = await project.connect.createConnectSession(input.provider);
              return {
                launchUrl: session.connectUrl ?? null,
                note: 'Show this link as text for the person to open.',
              };
            }
            const launch = await owned(input.scope, input.agentId).connect(input.provider);
            return { launchUrl: launch.launchUrl, note: 'Show this link as text for the person to open.' };
          },
        ),
    }),
    disconnect_account: createTool({
      id: 'disconnect_account',
      description:
        'Disconnect a connected account. Project accounts are shared: every agent and deployment using one loses it.',
      inputSchema: z.object({ scope: z.enum(['project', 'me', 'agent']), agentId: id.optional(), connectionId: id }),
      execute: async input =>
        guard(
          {
            tool: 'disconnect_account',
            summary: `Disconnect ${input.connectionId} (${
              input.scope === 'project'
                ? 'a project-wide account; everything using it loses access'
                : input.scope === 'agent'
                  ? `agent ${input.agentId}'s account`
                  : 'your account'
            })`,
            details: {
              scope: input.scope,
              connectionId: input.connectionId,
              ...(input.agentId ? { agentId: input.agentId } : {}),
            },
          },
          async () => {
            if (input.scope === 'project') {
              await project.connect.disconnect(input.connectionId);
            } else {
              await owned(input.scope, input.agentId).disconnect(input.connectionId);
            }
            return { disconnected: input.connectionId };
          },
        ),
    }),
  };

  return {
    tools: {
      ...tools,
      ...diagnosisTools(project),
      ...(options.coding ? codingTools(options.coding, guard) : {}),
      ...(options.resourceId ? fleetTools(project, options.resourceId, guard) : {}),
    },
    instructions: [
      PROJECT_TOOLS_INSTRUCTIONS,
      DIAGNOSIS_INSTRUCTIONS,
      ...(options.coding ? [CODING_INSTRUCTIONS] : []),
      ...(options.resourceId ? [FLEET_INSTRUCTIONS] : []),
    ].join('\n\n'),
  };
}

type Guard = (
  action: WorkstationAssistantAction,
  run: () => Promise<Record<string, unknown>>,
) => Promise<Record<string, unknown>>;

/**
 * Writes to managed agents' threads under the person's resource. Each looks the agent up first,
 * so the approval names it and an unknown id fails before anything is asked.
 */
function fleetTools(project: MastraProject, resourceId: string, guard: Guard) {
  return {
    delegate_task: createTool({
      id: 'delegate_task',
      description:
        "Hand a managed agent a task: posts it as a new turn in one of the person's threads with the agent (a new thread unless threadId is given) and returns the thread id. The agent runs on the Platform; this does not wait for its answer.",
      inputSchema: z.object({
        agentId: id,
        task: z.string().trim().min(1).max(20000),
        threadId: id.optional(),
      }),
      execute: async input => {
        let agent;
        try {
          agent = await project.getAgent(input.agentId);
        } catch (error) {
          return failure(error);
        }
        const threadId = input.threadId ?? `delegation-${randomUUID()}`;
        return guard(
          {
            tool: 'delegate_task',
            summary: `Send agent "${agent.name}" (${agent.id}) this task in ${
              input.threadId ? `thread ${input.threadId}` : 'a new thread'
            }; it starts working on the Platform right away`,
            details: redactForModel({ agentId: agent.id, threadId, task: input.task }) as Record<string, unknown>,
          },
          async () => {
            const response = await agent.conversation.sendMessage({
              resourceId,
              threadId,
              message: { contents: input.task },
            });
            return { delegated: true, agentId: agent.id, agentName: agent.name, threadId, runId: response.runId };
          },
        );
      },
    }),
    signal_agent: createTool({
      id: 'signal_agent',
      description:
        'Send a signal to a managed agent, into a thread it has with the person (threadId) or into one of its runs (runId). type user-message reads as the person speaking; reactive adds context from a system (tagName names it, e.g. ci-result, and defaults to system-reminder); notification reports an external event; system-reminder is guidance. A run in progress gets it on its next model request unless ifActive says otherwise; an idle thread keeps it for the next turn unless ifIdle is wake, which starts one. transient applies it to the current request only, never stored.',
      inputSchema: z
        .object({
          agentId: id,
          threadId: id.optional(),
          runId: id.optional(),
          type: z.enum(['user-message', 'reactive', 'notification', 'system-reminder']).default('user-message'),
          text: z.string().trim().min(1).max(4000),
          tagName: z
            .string()
            .regex(/^[A-Za-z_][\w.-]{0,63}$/, 'an XML-safe tag: a letter or _, then letters, digits, _, . or -')
            .optional(),
          attributes: z
            .record(
              z.string().regex(/^[A-Za-z_][\w.-]{0,63}$/, 'XML-safe attribute names'),
              z.union([z.string().max(500), z.number(), z.boolean()]),
            )
            .refine(attributes => Object.keys(attributes).length <= 20, 'at most 20 attributes')
            .optional(),
          transient: z.boolean().optional(),
          ifActive: z.enum(['deliver', 'persist', 'discard']).default('deliver'),
          ifIdle: z.enum(['wake', 'persist', 'discard']).default('persist'),
        })
        .refine(input => (input.threadId === undefined) !== (input.runId === undefined), {
          message: 'name exactly one of threadId or runId',
        }),
      execute: async input => {
        let agent;
        try {
          agent = await project.getAgent(input.agentId);
        } catch (error) {
          return failure(error);
        }
        const target = input.threadId ? `thread ${input.threadId}` : `run ${input.runId}`;
        const idle = input.threadId
          ? input.ifIdle === 'wake'
            ? '; an idle thread starts a turn'
            : input.ifIdle === 'persist'
              ? '; an idle thread keeps it for the next turn'
              : '; an idle thread drops it'
          : '';
        const signal = {
          type: input.type,
          contents: input.text,
          ...(input.tagName ? { tagName: input.tagName } : {}),
          ...(input.attributes ? { attributes: input.attributes } : {}),
          ...(input.transient !== undefined ? { transient: input.transient } : {}),
        };
        return guard(
          {
            tool: 'signal_agent',
            summary: `Send a ${input.type} signal to agent "${agent.name}" (${agent.id}) in ${target}${idle}`,
            details: redactForModel(input) as Record<string, unknown>,
          },
          async () => {
            const ifActive = { behavior: input.ifActive };
            const response = await agent.conversation.sendSignal(
              input.threadId
                ? { resourceId, threadId: input.threadId, signal, ifActive, ifIdle: { behavior: input.ifIdle } }
                : { runId: input.runId!, signal, ifActive },
            );
            return {
              signalled: true,
              agentId: agent.id,
              ...(input.threadId ? { threadId: input.threadId } : {}),
              runId: response.runId,
            };
          },
        );
      },
    }),
  };
}

function codingTools(host: WorkstationCodingHost, guard: Guard) {
  const safely = async (run: () => Promise<Record<string, unknown>>) => {
    try {
      return redactForModel(await run()) as Record<string, unknown>;
    } catch (error) {
      return failure(error);
    }
  };
  return {
    start_coding_task: createTool({
      id: 'start_coding_task',
      description:
        "Run Mastra Code on a coding task in this project's coding sandbox. Returns once the run has started.",
      inputSchema: z.object({
        task: z.string().trim().min(1).max(4000),
        repoUrl: z.string().trim().url().max(500).optional(),
        autonomous: z.boolean().default(false),
      }),
      execute: async input =>
        guard(
          {
            tool: 'start_coding_task',
            summary: `Run Mastra Code in ${host.describe()}${input.repoUrl ? ` on ${input.repoUrl}` : ''}, ${
              input.autonomous
                ? 'approving every tool itself (inside the sandbox only; what it changes there persists for later runs)'
                : 'asking before each edit and command'
            }`,
            details: redactForModel({
              task: input.task,
              ...(input.repoUrl ? { repoUrl: input.repoUrl } : {}),
              autonomous: input.autonomous,
            }) as Record<string, unknown>,
          },
          () => safely(() => host.start(input)),
        ),
    }),
    list_coding_runs: createTool({
      id: 'list_coding_runs',
      description: "The coding sandbox and this session's coding runs: status, outcome and what the agent reported.",
      inputSchema: z.object({}),
      execute: async () => safely(() => host.list()),
    }),
    stop_coding_task: createTool({
      id: 'stop_coding_task',
      description: 'Stop the coding run in progress, and everything it started in the sandbox.',
      inputSchema: z.object({}),
      execute: async () =>
        guard({ tool: 'stop_coding_task', summary: `Stop the coding run in ${host.describe()}`, details: {} }, () =>
          safely(() => host.stop()),
        ),
    }),
  };
}

/** Scores scanned per `list_failing_runs` page when looking for low ones. */
const SCORE_SCAN = 100;
/** Model spans `compare_runs` reads per run for the models it used. */
const COMPARE_MODELS = 3;

/** A payload as capped, redacted JSON text: however large the span's input, the model sees a bounded preview. */
const payloadPreview = (value: unknown): string | null =>
  value == null ? null : String(redactForModel(JSON.stringify(redactForModel(value)) ?? String(value)));

/** Reads only: each returns structured evidence from the project's traces, logs and scores. */
function diagnosisTools(project: MastraProject) {
  return {
    list_failing_runs: createTool({
      id: 'list_failing_runs',
      description:
        'Runs that failed, newest first, optionally for one managed agent or one deploy environment and within the last few hours. With scoreBelow, also the runs a scorer rated under that value, from the latest scores; scores are matched to an agent by its name, so a renamed agent’s older scores are missed. Read-only.',
      inputSchema: z.object({
        agentId: id
          .optional()
          .describe('A managed agent’s id. Its runs carry no environment, so environmentId is ignored with it.'),
        environmentId: id.optional().describe('A deploy environment’s id, for runs of deployed code.'),
        withinHours: z
          .number()
          .positive()
          .max(24 * 90)
          .optional()
          .describe('Only runs that started within this many hours. Omit for any time.'),
        scoreBelow: z
          .number()
          .finite()
          .optional()
          .describe(
            `Also list runs scored under this value, on the scorer’s own scale. Each page scans the next ${SCORE_SCAN} scores.`,
          ),
        page: pageInput.describe(
          `Zero-based; advances the failed runs (${MAX_ROWS} a page) and the score scan together.`,
        ),
      }),
      execute: async input => {
        try {
          let agentName: string | undefined;
          if (input.agentId) {
            const agent = (await project.listAgents())[input.agentId];
            if (!agent) throw new Error(`No agent ${input.agentId} in this project; list_agents names them`);
            agentName = agent.name;
          }
          const byEnvironment = input.environmentId !== undefined && !input.agentId;
          const observability = await project.getObservability(
            byEnvironment ? { environmentId: input.environmentId } : {},
          );
          const since =
            input.withinHours !== undefined ? new Date(Date.now() - input.withinHours * 3_600_000) : undefined;
          const failed = await observability.listTraces({
            status: 'error',
            page: input.page,
            perPage: MAX_ROWS,
            ...(input.agentId ? { agentId: input.agentId } : {}),
            ...(since ? { startedAfter: since } : {}),
          });
          const result: Record<string, unknown> = {
            runs: { rows: failed.items.map(failingRun), hasMore: failed.hasMore, page: input.page },
            ...(since ? { since: since.toISOString() } : {}),
            ...(input.agentId && input.environmentId
              ? {
                  environmentIgnored:
                    'A managed agent’s runs carry no environment, so these are from every environment.',
                }
              : {}),
          };
          if (input.scoreBelow !== undefined) {
            const below = input.scoreBelow;
            const scores = await observability.listScores({
              page: input.page,
              perPage: SCORE_SCAN,
              ...(agentName ? { entityName: agentName } : {}),
              ...(since ? { after: since } : {}),
            });
            const low = scores.items.filter(score => score.score !== null && score.score < below);
            result.lowScores = {
              below,
              scanned: scores.items.length,
              rows: low.slice(0, MAX_ROWS).map(scoreView),
              moreLow: low.length > MAX_ROWS,
              hasMore: scores.hasMore,
            };
          }
          return redactForModel(result) as Record<string, unknown>;
        } catch (error) {
          return failure(error);
        }
      },
    }),
    inspect_failure: createTool({
      id: 'inspect_failure',
      description: `Evidence for why one trace failed: the span its failure leads to, found by following failed spans down from the root, then other failed spans; each with its error, path, input and the tool calls around it. Also the slowest working spans, the model and token usage of the first ${DIAGNOSIS_LIMITS.models} model calls, error and warning logs, scores, and a one-line finding. Read-only and capped, whatever the trace’s size.`,
      inputSchema: z.object({ traceId: id }),
      execute: async input => {
        try {
          const observability = await project.getObservability();
          const { spans } = await observability.getTrace(input.traceId);
          const root = rootOf(spans);
          if (!root) throw new Error(`Trace ${input.traceId} has no spans`);
          const evidence = failureEvidence(spans);
          const detail = (spanId: string) => observability.getSpan(input.traceId, spanId).catch(() => undefined);
          const unavailable = (error: unknown) => ({ unavailable: failure(error).message });
          const [errorDetails, modelDetails, logs, scores] = await Promise.all([
            Promise.all(evidence.errors.map(error => detail(error.spanId))),
            Promise.all(evidence.modelSpanIds.map(detail)),
            Promise.all(
              (['fatal', 'error', 'warn'] as const).map(level =>
                observability.listLogs({ traceId: input.traceId, level, perPage: DIAGNOSIS_LIMITS.logs }),
              ),
            )
              .then(pages =>
                pages
                  .flatMap(page => page.items)
                  .sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? ''))
                  .slice(0, DIAGNOSIS_LIMITS.logs)
                  .map(log => ({ at: log.timestamp, level: log.level, message: log.message, spanId: log.spanId })),
              )
              .catch(unavailable),
            observability
              .listScores({ traceId: input.traceId, perPage: DIAGNOSIS_LIMITS.scores })
              .then(page => page.items.map(scoreView))
              .catch(unavailable),
          ]);
          const models = modelDetails.filter(detail => detail !== undefined).map(modelUse);
          const heaviest = models
            .filter(model => model.usage?.total != null)
            .sort((a, b) => b.usage!.total! - a.usage!.total!)[0];
          return redactForModel({
            traceId: input.traceId,
            name: root.name,
            agent: root.entityName,
            status: root.status,
            durationMs: root.durationMs,
            spanCount: evidence.spanCount,
            errorCount: evidence.errorCount,
            finding: findingFor(root, evidence),
            errors: evidence.errors.map((error, index) => ({
              ...error,
              ...(errorDetails[index]
                ? { input: payloadPreview(errorDetails[index].input) }
                : { input: null, inputUnavailable: 'The span’s detail could not be read.' }),
            })),
            slowest: evidence.slowest,
            modelCalls: evidence.modelCallCount,
            models,
            heaviestModelCall: heaviest ? heaviest.spanId : null,
            logs,
            scores,
          }) as Record<string, unknown>;
        } catch (error) {
          return failure(error);
        }
      },
    }),
    compare_runs: createTool({
      id: 'compare_runs',
      description: `Sets a failing run against a passing one of the same agent: the first step where they part (by start order, so steps that ran in parallel can appear to part), steps only one of them took, step and error counts, durations, and the models and tokens of each run’s first ${COMPARE_MODELS} model calls. Read-only.`,
      inputSchema: z.object({
        failingTraceId: id,
        passingTraceId: id.optional().describe('Omit to use the agent’s latest successful run.'),
      }),
      execute: async input => {
        try {
          const observability = await project.getObservability();
          const failing = await observability.getTrace(input.failingTraceId);
          const failingRoot = rootOf(failing.spans);
          if (!failingRoot) throw new Error(`Trace ${input.failingTraceId} has no spans`);
          let passingId = input.passingTraceId;
          if (!passingId) {
            if (failingRoot.entityType !== 'agent' || !failingRoot.entityId) {
              throw new Error(
                `${failingRoot.name} is not an agent run, so no passing run can be picked for it; pass passingTraceId`,
              );
            }
            const passed = await observability.listTraces({
              agentId: failingRoot.entityId,
              status: 'success',
              perPage: 5,
            });
            passingId = passed.items.find(trace => trace.traceId !== input.failingTraceId)?.traceId;
            if (!passingId) {
              return redactForModel({
                compared: false,
                message: `${failingRoot.entityName ?? failingRoot.entityId} has no recent successful run to compare against.`,
              }) as Record<string, unknown>;
            }
          }
          const passing = await observability.getTrace(passingId);
          const passingRoot = rootOf(passing.spans);
          if (!passingRoot) throw new Error(`Trace ${passingId} has no spans`);
          const usedModels = async (traceId: string, spans: typeof failing.spans) => {
            const ids = spans
              .filter(span => span.spanType === 'model_generation')
              .sort((a, b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? ''))
              .slice(0, COMPARE_MODELS)
              .map(span => span.spanId);
            const details = await Promise.all(
              ids.map(spanId => observability.getSpan(traceId, spanId).catch(() => undefined)),
            );
            const uses = details.filter(detail => detail !== undefined).map(modelUse);
            const totals = uses.map(use => use.usage?.total).filter(total => total != null);
            return {
              models: [...new Set(uses.map(use => use.model).filter(model => model !== null))],
              tokens: totals.length > 0 ? totals.reduce((sum, total) => sum + total, 0) : null,
            };
          };
          const [failingModels, passingModels] = await Promise.all([
            usedModels(input.failingTraceId, failing.spans),
            usedModels(passingId, passing.spans),
          ]);
          const run = (traceId: string, root: NonNullable<typeof failingRoot>) => ({
            traceId,
            name: root.name,
            agent: root.entityName,
            status: root.status,
          });
          return redactForModel({
            compared: true,
            failing: run(input.failingTraceId, failingRoot),
            passing: { ...run(passingId, passingRoot), pickedForYou: input.passingTraceId === undefined },
            sameAgent:
              failingRoot.entityId !== null
                ? failingRoot.entityId === passingRoot.entityId
                : failingRoot.entityName === passingRoot.entityName,
            ...compareRuns(failing.spans, passing.spans),
            models: {
              failing: failingModels.models,
              passing: passingModels.models,
              changed:
                failingModels.models.length === 0 || passingModels.models.length === 0
                  ? null
                  : failingModels.models.join() !== passingModels.models.join(),
            },
            modelUsage: { failing: failingModels.tokens, passing: passingModels.tokens },
          }) as Record<string, unknown>;
        } catch (error) {
          return failure(error);
        }
      },
    }),
  };
}
