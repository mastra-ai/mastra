import { createTool } from '@mastra/core/tools';
import type { Tool, ToolAnnotations } from '@mastra/core/tools';
import { z } from 'zod';

import { allows, isAdminRequest, isReadRequest } from '../access.js';
import type { FactoryAccess } from '../access.js';
import { requestOnBehalfOf } from '../auth.js';
import type { FactoryAuthUser } from '../auth.js';
import { FACTORY_ROUTE_CONTRACTS } from '../routes/contracts.js';
import type { FactoryRouteContract, FactoryRouteContractKey } from '../routes/contracts.js';

/**
 * Contracts an MCP client doesn't get as API tools: the endpoint serves one
 * project, so listing, creating and deleting projects don't apply; the rest
 * already have a Factory tool that does more than the route.
 */
const NOT_OFFERED = new Set<FactoryRouteContractKey>([
  'projectList',
  'projectCreate',
  'projectDelete',
  // factory_list_work_items, factory_create_work_item, factory_update_work_item, factory_transition_work_item
  'workItemList',
  'workItemCreate',
  'workItemUpdate',
  'workItemTransition',
  // factory_retry_decision, factory_dismiss_decision
  'decisionRetry',
  'decisionDismiss',
  // factory_list_attention
  'attentionList',
]);

const PROJECT_PATH_PREFIX = '/web/factory/projects/:id';

/** Sends a request into the Factory's own HTTP server. */
export type FactoryDispatch = (request: Request) => Promise<Response>;

export interface FactoryContractToolsOptions {
  factoryProjectId: string;
  access: FactoryAccess;
  /** The caller the routes see. */
  user: FactoryAuthUser;
  /** Origin the in-process requests are addressed to. */
  origin: string;
  dispatch: FactoryDispatch;
}

/** `boardPhases` → `factory_board_phases`. */
export function contractToolName(key: string): string {
  return `factory_${key.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`)}`;
}

function pathParams(contract: FactoryRouteContract): string[] {
  return [...contract.path.matchAll(/:(\w+)/g)].map(match => match[1]!);
}

/** Whether the project in the path is the one the endpoint serves, filled in rather than asked for. */
function namesProject(contract: FactoryRouteContract): boolean {
  return contract.path.startsWith(PROJECT_PATH_PREFIX);
}

/** The path with every parameter filled, for the access checks that match concrete paths. */
function samplePath(contract: FactoryRouteContract): string {
  return contract.path.replace(/:\w+/g, 'x');
}

function annotations(contract: FactoryRouteContract): ToolAnnotations {
  const title = contract.description;
  if (isReadRequest(contract.method, samplePath(contract))) {
    return { title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  }
  return {
    title,
    readOnlyHint: false,
    destructiveHint: contract.method !== 'POST' || /reset|reroute|apply/i.test(contract.path),
    idempotentHint: contract.method === 'PUT' || contract.method === 'DELETE',
    openWorldHint: false,
  };
}

/** What an MCP client fills in, as JSON Schema: the path's own parameters, then `query` and `body` as the route takes them. */
function inputJsonSchema(contract: FactoryRouteContract): Record<string, unknown> {
  const shape: Record<string, z.ZodType> = {};
  const pathShape = (contract.pathSchema as z.ZodObject | undefined)?.shape ?? {};
  for (const name of pathParams(contract)) {
    if (name === 'id' && namesProject(contract)) continue;
    shape[name] = (pathShape[name] as z.ZodType | undefined) ?? z.string();
  }
  if (contract.querySchema) {
    shape.query = contract.querySchema.safeParse({}).success ? contract.querySchema.optional() : contract.querySchema;
  }
  if (contract.bodySchema) shape.body = contract.bodySchema;
  // The input side: the route parses what it's sent, so that's what to send.
  return z.toJSONSchema(z.object(shape), { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
}

function queryString(query: unknown): string {
  if (!query || typeof query !== 'object') return '';
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    // Arrays are repeated keys, as the routes read them.
    if (Array.isArray(value)) for (const entry of value) params.append(name, String(entry));
    else params.set(name, typeof value === 'object' ? JSON.stringify(value) : String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

function refusalMessage(status: number, payload: unknown, text: string): string {
  if (payload && typeof payload === 'object') {
    const { message, error } = payload as { message?: unknown; error?: unknown };
    if (typeof message === 'string' && message) return `${status}: ${message}`;
    if (typeof error === 'string' && error) return `${status}: ${error}`;
  }
  return `${status}: ${text || 'request failed'}`;
}

function contractTool(key: string, contract: FactoryRouteContract, options: FactoryContractToolsOptions) {
  return createTool({
    id: contractToolName(key),
    description: `${contract.description}. Same as \`${contract.method} ${contract.path}\` in the Factory API.`,
    inputSchema: inputJsonSchema(contract),
    execute: async input => {
      const args = (input ?? {}) as Record<string, unknown>;
      const path = contract.path.replace(/:(\w+)/g, (_, name: string) => {
        const value = name === 'id' && namesProject(contract) ? options.factoryProjectId : args[name];
        if (typeof value !== 'string' || !value) throw new Error(`Missing \`${name}\`.`);
        return encodeURIComponent(value);
      });
      const hasBody = contract.bodySchema !== undefined;
      const response = await requestOnBehalfOf(options.user, headers =>
        options.dispatch(
          new Request(`${options.origin}${path}${queryString(args.query)}`, {
            method: contract.method,
            headers: {
              ...headers,
              Accept: 'application/json',
              ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
            },
            ...(hasBody ? { body: JSON.stringify(args.body ?? {}) } : {}),
          }),
        ),
      );
      const text = await response.text();
      let payload: unknown = null;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch {
        payload = text;
      }
      if (!response.ok) throw new Error(refusalMessage(response.status, payload, text));
      return payload ?? { ok: true };
    },
  });
}

/**
 * A tool for each Factory API route a caller with `access` may use, run
 * through the Factory's own HTTP server as that caller, so it gets exactly the
 * checks and results the UI does.
 */
export function createFactoryContractTools(
  options: FactoryContractToolsOptions,
): Record<string, Tool<any, any, any, any>> {
  const tools: Record<string, Tool<any, any, any, any>> = {};
  for (const [key, contract] of Object.entries(FACTORY_ROUTE_CONTRACTS) as Array<
    [FactoryRouteContractKey, FactoryRouteContract]
  >) {
    if (NOT_OFFERED.has(key)) continue;
    const path = samplePath(contract);
    if (!isReadRequest(contract.method, path) && !allows(options.access, 'write')) continue;
    if (isAdminRequest(contract.method, path) && !allows(options.access, 'admin')) continue;
    const tool = contractTool(key, contract, options);
    tool.mcp = { ...tool.mcp, annotations: annotations(contract) };
    tools[contractToolName(key)] = tool;
  }
  return tools;
}
