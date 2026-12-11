import { createTool } from '@mastra/core/tools';
import type { Tool, ToolAnnotations } from '@mastra/core/tools';

import { allows, isAdminRequest, isReadRequest } from '../access.js';
import type { FactoryAccess } from '../access.js';
import {
  NOT_OFFERED,
  contractToolName,
  inputJsonSchema,
  namesProject,
  queriesProject,
  refusalMessage,
} from '../api/mcp.js';
import { FACTORY_ROUTE_CONTRACTS } from '../routes/contracts.js';
import type { FactoryRouteContract, FactoryRouteContractKey } from '../routes/contracts.js';

/** POSTs that only look: they answer from what's there and change nothing. */
const LOOKS_ONLY = new Set<FactoryRouteContractKey>(['intakeDryRun', 'intakeTest']);

export interface FactoryContractToolsOptions {
  factoryProjectId: string;
  access: FactoryAccess;
  /** Whether the caller administers the org; tools only admins may use are left out otherwise. */
  admin: boolean;
  /** Origin the requests are addressed to. */
  origin: string;
  /** Runs one request as the caller. */
  send: (request: Request) => Promise<Response>;
  /** Contracts an operation already offers as a tool. */
  served: ReadonlySet<FactoryRouteContractKey>;
}

/** The path with every parameter filled, for the access checks that match concrete paths. */
function samplePath(contract: FactoryRouteContract): string {
  return contract.path.replace(/:\w+/g, 'x');
}

// The hints say what a call does, not who may make it: marking an inbox item
// read is open to viewers, yet it still changes something.
function annotations(key: FactoryRouteContractKey, contract: FactoryRouteContract): ToolAnnotations {
  const title = contract.description;
  if (contract.method === 'GET' || LOOKS_ONLY.has(key)) {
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
      const query = queriesProject(contract)
        ? { ...(args.query as object | undefined), projectId: options.factoryProjectId }
        : args.query;
      const hasBody = contract.bodySchema !== undefined;
      const response = await options.send(
        new Request(`${options.origin}${path}${queryString(query)}`, {
          method: contract.method,
          headers: { Accept: 'application/json', ...(hasBody ? { 'Content-Type': 'application/json' } : {}) },
          ...(hasBody ? { body: JSON.stringify(args.body ?? {}) } : {}),
        }),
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
 * A tool for each Factory API route the caller may use, run by the route's own
 * handler as that caller, so it gets exactly the checks and results the UI does.
 */
export function createFactoryContractTools(
  options: FactoryContractToolsOptions,
): Record<string, Tool<any, any, any, any>> {
  const tools: Record<string, Tool<any, any, any, any>> = {};
  for (const [key, contract] of Object.entries(FACTORY_ROUTE_CONTRACTS) as Array<
    [FactoryRouteContractKey, FactoryRouteContract]
  >) {
    if (NOT_OFFERED.has(key) || options.served.has(key)) continue;
    const path = samplePath(contract);
    if (!isReadRequest(contract.method, path) && !allows(options.access, 'write')) continue;
    if ((contract.adminOnly || isAdminRequest(contract.method, path)) && !options.admin) continue;
    const tool = contractTool(key, contract, options);
    tool.mcp = { ...tool.mcp, annotations: annotations(key, contract) };
    tools[contractToolName(key)] = tool;
  }
  return tools;
}
