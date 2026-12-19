import type { JSONSchema7 } from '@mastra/schema-compat';

/** Live sends `parameters` directly, without the AI SDK's JSON Schema to OpenAPI conversion. */
export function toLiveParameters(schema: JSONSchema7 | boolean): Record<string, unknown> {
  if (typeof schema === 'boolean') return {};
  const result: Record<string, unknown> = {};
  for (const key of ['description', 'title', 'enum', 'format', 'required'] as const) {
    if (schema[key] !== undefined) result[key] = schema[key];
  }

  // The Gemini compatibility layer already supplies an enum for a string literal.
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  const nonNull = types.filter(type => type !== 'null');
  if (types.includes('null')) result.nullable = true;
  if (nonNull.length === 1) result.type = nonNull[0];
  else if (nonNull.length > 1) result.anyOf = nonNull.map(type => ({ type }));
  else if (types.length) result.type = 'object';

  if (schema.properties) {
    result.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([name, value]) => [name, toLiveParameters(value)]),
    );
  }
  if (schema.items && !Array.isArray(schema.items)) result.items = toLiveParameters(schema.items);
  if (schema.anyOf) {
    const branches = schema.anyOf.filter(branch => typeof branch === 'boolean' || branch.type !== 'null');
    if (branches.length !== schema.anyOf.length) result.nullable = true;
    if (branches.length === 1) Object.assign(result, toLiveParameters(branches[0]!));
    else if (branches.length) result.anyOf = branches.map(toLiveParameters);
  }
  if (schema.$ref) result.ref = schema.$ref.replace(/^#\/(definitions|\$defs)\//, '#/defs/');
  const definitions = schema.definitions ?? schema.$defs;
  if (definitions) {
    result.defs = Object.fromEntries(
      Object.entries(definitions).map(([name, value]) => [name, toLiveParameters(value)]),
    );
  }
  return result;
}
