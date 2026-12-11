import { createTool } from '@mastra/core/tools';
import type { Tool, ToolAnnotations } from '@mastra/core/tools';
import { z } from 'zod';

import { allows } from '../access.js';
import type { FactoryAccess } from '../access.js';
import { ADMIN_REFUSAL, READ_ONLY_REFUSAL } from '../auth.js';
import type { FactoryRouteContract, FactoryRouteContractKey } from '../routes/contracts.js';
import type { FactoryOperation, OperationContext, OperationInput, OperationResult } from './operation.js';
import { OperationError } from './operation.js';

/**
 * Operations an MCP client doesn't get as tools: the endpoint serves one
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

/** Whether the route picks its project from `?projectId`, filled in rather than asked for. */
function queriesProject(contract: FactoryRouteContract): boolean {
  return Boolean((contract.querySchema as z.ZodObject | undefined)?.shape?.projectId);
}

/** What an MCP client fills in, as JSON Schema: the path's own parameters, then `query` and `body` as the route takes them. */
function inputJsonSchema(contract: FactoryRouteContract): Record<string, unknown> {
  const shape: Record<string, z.ZodType> = {};
  const pathShape = (contract.pathSchema as z.ZodObject | undefined)?.shape ?? {};
  for (const name of pathParams(contract)) {
    if (name === 'id' && namesProject(contract)) continue;
    shape[name] = (pathShape[name] as z.ZodType | undefined) ?? z.string().min(1);
  }
  if (contract.querySchema) {
    let query = contract.querySchema as z.ZodType;
    if (queriesProject(contract)) query = (query as z.ZodObject).omit({ projectId: true });
    shape.query = query.safeParse({}).success ? query.optional() : query;
  }
  if (contract.bodySchema) shape.body = contract.bodySchema;
  // The input side: the operation parses what it's sent, so that's what to send.
  return z.toJSONSchema(z.object(shape), { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
}

/** A validation refusal's `issues`, so a caller can tell which field to fix. */
function issueDetails(payload: object): string {
  const { issues } = payload as { issues?: unknown };
  if (!Array.isArray(issues) || issues.length === 0) return '';
  const lines = issues.map(issue => {
    const { message, path } = (issue ?? {}) as { message?: unknown; path?: unknown };
    const at = Array.isArray(path) && path.length ? `${path.join('.')}: ` : '';
    return `${at}${typeof message === 'string' ? message : 'invalid'}`;
  });
  return ` (${lines.join('; ')})`;
}

function refusalMessage(status: number, payload: unknown, text = ''): string {
  if (payload && typeof payload === 'object') {
    const { message, error, result } = payload as { message?: unknown; error?: unknown; result?: unknown };
    const reason = typeof message === 'string' && message ? message : typeof error === 'string' && error ? error : '';
    if (reason) return `${status}: ${reason}${issueDetails(payload)}`;
    // A rejected start answers `{ result: { code, reason } }`.
    if (result && typeof result === 'object') {
      const { code, reason: why } = result as { code?: unknown; reason?: unknown };
      const parts = [code, why].filter((part): part is string => typeof part === 'string' && part !== '');
      if (parts.length) return `${status}: ${parts.join(': ')}`;
    }
  }
  return `${status}: ${text || 'request failed'}`;
}

// No `openWorldHint`: some operations reach past the Factory (an environment build starts a sandbox build), so clients keep the open-world default.
function annotations(operation: FactoryOperation): ToolAnnotations {
  const title = operation.contract.description;
  if (operation.effect === 'read') {
    return { title, readOnlyHint: true, destructiveHint: false, idempotentHint: true };
  }
  const { method } = operation.contract;
  return {
    title,
    readOnlyHint: false,
    destructiveHint: operation.effect === 'destructive',
    // Only a delete is safe to repeat: a repeated PUT can still start work, e.g. a sandbox variable save starts another build.
    idempotentHint: method === 'DELETE',
  };
}

/** A query parameter's values as a URL would carry them: arrays repeat, objects are JSON. */
function queryValues(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) return value.map(String);
  return [typeof value === 'object' ? JSON.stringify(value) : String(value)];
}

/** The tool call's arguments as the operation reads a request: the endpoint's project filled in. */
function toolInput(
  operation: FactoryOperation,
  args: Record<string, unknown>,
  factoryProjectId: string,
): OperationInput {
  const { contract } = operation;
  const query: Record<string, unknown> = {
    ...(args.query as object | undefined),
    ...(queriesProject(contract) ? { projectId: factoryProjectId } : {}),
  };
  return {
    param: name => {
      if (name === 'id' && namesProject(contract)) return factoryProjectId;
      // Validating the call may coerce a numeric-looking path segment; a URL carries it as text.
      const value = args[name];
      return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
    },
    query: name => queryValues(query[name])?.[0],
    queries: name => queryValues(query[name]),
    json: async () => {
      if (args.body === undefined) throw new SyntaxError('No JSON body was sent.');
      return args.body;
    },
    contentType: () => (args.body === undefined ? undefined : 'application/json'),
  };
}

function toolOutput(result: OperationResult): unknown {
  switch (result.kind) {
    case 'json':
      if (result.status >= 400) throw new Error(refusalMessage(result.status, result.body));
      return result.body ?? { ok: true };
    case 'empty':
      if (result.status >= 400) throw new Error(refusalMessage(result.status, null));
      return { ok: true };
    case 'revalidated':
      return JSON.parse(result.answer.json);
    case 'text':
      if (result.status >= 400) throw new Error(refusalMessage(result.status, JSON.parse(result.body)));
      return JSON.parse(result.body);
    case 'compressible':
      return JSON.parse(result.body.json);
  }
}

export interface OperationToolsOptions {
  operations: readonly FactoryOperation[];
  /** The project the endpoint serves. */
  factoryProjectId: string;
  access: FactoryAccess;
  /** Whether the caller administers the org. */
  admin: boolean;
  /** The caller as each call's operation sees them. */
  context: () => OperationContext;
}

/** Why the caller may not run the operation at all, in the order and words the auth gate refuses: undefined when they may. */
function refusal(operation: FactoryOperation, caller: { access: FactoryAccess; admin: boolean }) {
  if (!allows(caller.access, operation.access === 'admin' ? 'write' : operation.access)) return READ_ONLY_REFUSAL;
  if (operation.access === 'admin' && !caller.admin) return operation.adminRefusal ?? ADMIN_REFUSAL;
  return undefined;
}

/** Runs one call of the operation as the caller: refused outright when their access doesn't reach it. */
export async function runOperation(
  operation: FactoryOperation,
  args: Record<string, unknown>,
  options: Omit<OperationToolsOptions, 'operations'>,
): Promise<unknown> {
  try {
    const refused = refusal(operation, options);
    if (refused) throw new OperationError(403, refused);
    return toolOutput(await operation.handle(toolInput(operation, args, options.factoryProjectId), options.context()));
  } catch (error) {
    if (error instanceof OperationError) throw new Error(refusalMessage(error.status, error.body));
    throw error;
  }
}

/**
 * A tool for each operation the caller may run, called in process as them:
 * what it shows and how it's marked come from the operation's declarations.
 */
export function createOperationTools(options: OperationToolsOptions): Record<string, Tool<any, any, any, any>> {
  const tools: Record<string, Tool<any, any, any, any>> = {};
  for (const operation of options.operations) {
    // What the caller can't run isn't listed; `runOperation` refuses it all the same.
    if (NOT_OFFERED.has(operation.key) || refusal(operation, options)) continue;
    const { contract } = operation;
    const tool = createTool({
      id: contractToolName(operation.key),
      description: `${contract.description}. Same as \`${contract.method} ${contract.path}\` in the Factory API.`,
      inputSchema: inputJsonSchema(contract),
      execute: input => runOperation(operation, (input ?? {}) as Record<string, unknown>, options),
    });
    tool.mcp = { ...tool.mcp, annotations: annotations(operation) };
    tools[contractToolName(operation.key)] = tool;
  }
  return tools;
}
