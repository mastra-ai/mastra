import type { JSONSchema7 } from '@mastra/schema-compat';

/** Live sends `parameters` directly, without the AI SDK's JSON Schema to OpenAPI conversion. */
export function toLiveParameters(root: JSONSchema7): Record<string, unknown> {
  const visiting = new Set<string>();
  return convert(root);

  function convert(schema: JSONSchema7 | boolean): Record<string, unknown> {
    if (typeof schema === 'boolean') return {};
    if (schema.$ref) {
      const ref = schema.$ref;
      // Live has no definition table. Expand each reference once per path and stop at a recursive edge.
      if (visiting.has(ref)) return { type: 'object' };
      const match = /^#\/(definitions|\$defs)\/([^/]+)$/.exec(ref);
      const definitions = match?.[1] === '$defs' ? root.$defs : root.definitions;
      const name = match?.[2]?.replace(/~1/g, '/').replace(/~0/g, '~');
      const target =
        ref === '#' ? root : definitions && name && Object.hasOwn(definitions, name) ? definitions[name] : undefined;
      if (target === undefined) return { type: 'object' };
      visiting.add(ref);
      const converted = convert(target);
      visiting.delete(ref);
      if (schema.description) converted.description = schema.description;
      return converted;
    }
    const result: Record<string, unknown> = {};
    for (const key of ['description', 'title', 'enum', 'format', 'required'] as const) {
      if (schema[key] !== undefined) result[key] = schema[key];
    }

    // The AI SDK forwards minLength directly, but Live only receives the OpenAPI subset.
    if (schema.minLength !== undefined && schema.minLength > 0) {
      const note = `At least ${schema.minLength} character${schema.minLength === 1 ? '' : 's'}.`;
      result.description = schema.description ? `${schema.description} ${note}` : note;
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
        Object.entries(schema.properties).map(([name, value]) => [name, convert(value)]),
      );
    }
    // Live has no allOf. Combine object members after expanding their references.
    if (schema.allOf) {
      const members = schema.allOf.map(convert).filter(member => member.type === 'object' || member.properties);
      if (members.length) {
        result.type = 'object';
        result.properties = Object.assign(
          Object.create(null),
          ...members.map(member => member.properties),
          result.properties,
        );
        const required = [...members, result].flatMap(member =>
          Array.isArray(member.required) ? member.required : [],
        );
        if (required.length) result.required = [...new Set(required)];
      }
    }
    if (schema.items && !Array.isArray(schema.items)) result.items = convert(schema.items);
    if (schema.anyOf) {
      const branches = schema.anyOf.filter(branch => typeof branch === 'boolean' || branch.type !== 'null');
      if (branches.length !== schema.anyOf.length) result.nullable = true;
      if (branches.length === 1) Object.assign(result, convert(branches[0]!));
      else if (branches.length) result.anyOf = branches.map(convert);
    }
    return result;
  }
}
