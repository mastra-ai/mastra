import { isStandardSchemaWithJSON, standardSchemaToJSONSchema, toStandardSchema } from '@mastra/core/schema';
import { jsonSchemaToTsString } from '@mastra/core/tools';

type JsonSchema = Parameters<typeof jsonSchemaToTsString>[0];

/** A tool the program can call, under the name the model calls it. */
export interface CatalogEntry {
  name: string;
  description: string;
  tool: unknown;
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** How the program calls a tool: `tools.name` for identifiers, `tools["name"]` otherwise. */
export function toolPath(name: string): string {
  return IDENTIFIER.test(name) ? `tools.${name}` : `tools[${JSON.stringify(name)}]`;
}

function isJsonSchemaObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  return ['type', 'properties', 'anyOf', 'oneOf', 'allOf', 'items', 'enum', 'const', '$schema'].some(
    key => key in value,
  );
}

/**
 * The JSON Schema of whatever a tool carries: an AI SDK `Schema` (converted tools' `parameters`),
 * a Standard Schema (Mastra tools), a Zod schema, or a plain JSON Schema (converted output schemas).
 */
export function toJsonSchema(schema: unknown, io: 'input' | 'output'): JsonSchema {
  if (schema === undefined || schema === null) return undefined;
  try {
    if (typeof schema === 'object' && 'jsonSchema' in schema) {
      const json = (schema as { jsonSchema: unknown }).jsonSchema;
      if (isJsonSchemaObject(json)) return json as JsonSchema;
    }
    if (isStandardSchemaWithJSON(schema)) return standardSchemaToJSONSchema(schema, { io }) as JsonSchema;
    if (typeof schema === 'object' && '~standard' in schema) {
      return standardSchemaToJSONSchema(toStandardSchema(schema as never), { io }) as JsonSchema;
    }
    if (isJsonSchemaObject(schema)) return schema as JsonSchema;
  } catch {
    // A schema that can't be converted is described as `unknown`.
  }
  return undefined;
}

export interface ToolDescription {
  name: string;
  description: string;
  /** How to call it, with TypeScript-like input and output types. */
  signature: string;
  input: string;
  output: string;
}

export function describeTool(entry: CatalogEntry): ToolDescription {
  const tool = entry.tool as {
    parameters?: unknown;
    inputSchema?: unknown;
    outputSchema?: unknown;
    toModelOutput?: unknown;
  };
  const input = jsonSchemaToTsString(toJsonSchema(tool.parameters ?? tool.inputSchema, 'input'));
  // A program receives what `toModelOutput` makes of the result, which the output schema doesn't describe.
  const output =
    typeof tool.toModelOutput === 'function'
      ? 'unknown'
      : jsonSchemaToTsString(toJsonSchema(tool.outputSchema, 'output'));
  return {
    name: entry.name,
    description: entry.description,
    signature: `${toolPath(entry.name)}(input: ${input}): Promise<${output}>`,
    input,
    output,
  };
}

const TOKEN_SPLIT = /[\s\-_.,;:!?()[\]{}'"/\\]+/;

function tokenize(text: string): string[] {
  return [
    ...new Set(
      text
        .toLowerCase()
        .split(TOKEN_SPLIT)
        .filter(token => token.length >= 2),
    ),
  ];
}

export interface SearchResult {
  name: string;
  description: string;
}

/**
 * Keyword search over tool names and descriptions. Name matches weigh more than description matches,
 * and a query naming a tool exactly ranks it first.
 */
export function searchCatalog(entries: CatalogEntry[], query: string, limit: number): SearchResult[] {
  const normalized = query.trim().toLowerCase();
  const tokens = tokenize(normalized);
  const scored = entries.map(entry => {
    const name = entry.name.toLowerCase();
    const nameTokens = new Set(tokenize(entry.name));
    const descriptionTokens = new Set(tokenize(entry.description));
    let score = name === normalized ? 10 : 0;
    for (const token of tokens) {
      if (nameTokens.has(token)) score += 3;
      else if (name.includes(token)) score += 2;
      if (descriptionTokens.has(token)) score += 1;
    }
    return { entry, score };
  });
  return scored
    .filter(item => normalized === '' || item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ entry }) => ({
      name: entry.name,
      description: entry.description.length > 200 ? `${entry.description.slice(0, 197)}...` : entry.description,
    }));
}

/** Up to three tool names close to a name that does not exist. */
export function suggestNames(entries: CatalogEntry[], name: string): string[] {
  const lower = name.toLowerCase();
  const close = entries
    .map(entry => entry.name)
    .filter(candidate => {
      const other = candidate.toLowerCase();
      return other.includes(lower) || lower.includes(other);
    });
  if (close.length > 0) return close.slice(0, 3);
  return searchCatalog(entries, name, 3).map(result => result.name);
}
