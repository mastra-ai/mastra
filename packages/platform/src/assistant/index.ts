import { Agent } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import type { MastraProject } from '../mastra-platform';
import { MastraPlatformError } from '../provisioning/index';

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
}

const DEFAULT_GATEWAY_URL = 'https://gateway-api.mastra.ai';
const DEFAULT_MODEL = 'openai/gpt-5-mini';
/** Most rows a read tool returns in one call; the result says when more exist. */
const MAX_ROWS = 20;
/** Longest text a tool result carries per field. */
const MAX_TEXT = 2000;

const SECRET_KEY = /secret|token|password|credential|api.?key|authorization|connection.?(string|url|uri)|cookie/i;

/** Masks structured secret-bearing fields and URL userinfo before a value reaches the model. */
export function redactForModel(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(/\/\/[^/@\s]+@/g, '//[redacted]@').slice(0, MAX_TEXT);
  }
  if (Array.isArray(value)) return value.slice(0, MAX_ROWS).map(redactForModel);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY.test(key) && entry != null ? '[redacted]' : redactForModel(entry);
    }
    return out;
  }
  return value;
}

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

const INSTRUCTIONS = `You are the Mastra Workstation assistant for one Platform project.
You answer questions about the project's agents, traces, infrastructure, knowledge, memory and
connections using your tools, and you make the changes the person asks for.
Rules:
- Use tools for facts; never invent IDs, statuses or counts.
- Changes always go through their tool, which asks the person to approve first. If a change is
  declined, accept that and say so; never retry a declined change.
- Connection sign-in links must be shown to the person as text; you cannot open them.
- Keep answers short and concrete; name the IDs you acted on.`;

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
    const confirm = options.confirm;

    const guard = async (
      action: WorkstationAssistantAction,
      run: () => Promise<Record<string, unknown>>,
    ): Promise<Record<string, unknown>> => {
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

    this.agent = new Agent({
      id: 'workstation-assistant',
      name: 'Workstation assistant',
      instructions: INSTRUCTIONS,
      // Not 'mastra': with MASTRA_GATEWAY_API_KEY in the environment the model router would match
      // that id to its built-in Gateway and drop the provider prefix (`openai/gpt-5-mini` would be
      // sent as `gpt-5-mini`). The explicit URL and key already point at the Gateway.
      model: {
        providerId: 'mastra-gateway',
        modelId: this.modelId,
        url: `${gatewayUrl}/v1`,
        apiKey: gatewayApiKey,
      },
      tools,
    });
  }
}
