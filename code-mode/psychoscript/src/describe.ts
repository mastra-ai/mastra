import { isStandardSchemaWithJSON, standardSchemaToJSONSchema, toStandardSchema } from '@mastra/core/schema';
import { jsonSchemaToTsString } from '@mastra/core/tools';
import { toolPath } from './catalog';
import type { CatalogEntry, ToolDescription } from './catalog';

type JsonSchema = Parameters<typeof jsonSchemaToTsString>[0];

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
