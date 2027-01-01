import type { JSONSchema7, JSONSchema7Definition } from 'json-schema';
import { z } from 'zod/v4';

// Match both the Zod check and its generated pattern. A format alone cannot
// distinguish a built-in from a custom regex or a metadata override.
function formatHint(check: unknown, field: JSONSchema7): string | undefined {
  if (check instanceof z.core.$ZodUUID && field.format === 'uuid') {
    const { version } = check._zod.def;
    if (version !== undefined && version !== 'v4' && version !== 'v6' && version !== 'v7') return;
    if (field.pattern === z.regexes.uuid(version ? Number(version.slice(1)) : undefined).source) {
      return version ? `UUID ${version}.` : '';
    }
  }
  if (check instanceof z.core.$ZodISODateTime && field.format === 'date-time') {
    const { precision, local, offset } = check._zod.def;
    if (precision != null || local) return;
    if (field.pattern === z.regexes.datetime({ offset }).source) return offset ? '' : 'UTC, ending in Z.';
  }
  if (check instanceof z.core.$ZodISODate && field.format === 'date' && field.pattern === z.regexes.date.source)
    return '';
}

// Only visit corresponding nodes in the tool's private JSON export. Provider
// rewrites (e.g. maps turned into entry arrays) may no longer have a match.
export function shortenToolFormats(source: unknown, node: JSONSchema7Definition | undefined): void {
  if (!node || typeof node !== 'object' || !(source instanceof z.core.$ZodType)) return;
  if (node.pattern && z.globalRegistry.get(source)?.pattern !== undefined) return;
  const def = (source as z.core.$ZodTypes)._zod.def;
  switch (def.type) {
    case 'object':
      for (const [key, child] of Object.entries(node.properties ?? {})) shortenToolFormats(def.shape[key], child);
      break;
    case 'array':
      if (!Array.isArray(node.items)) shortenToolFormats(def.element, node.items);
      break;
    case 'record':
      shortenToolFormats(def.valueType, node.additionalProperties);
      break;
    case 'union': {
      const branches = node.anyOf ?? node.oneOf;
      if (branches?.length === def.options.length)
        branches.forEach((child, i) => shortenToolFormats(def.options[i], child));
      break;
    }
    case 'nullable':
    case 'optional':
    case 'default':
    case 'prefault':
    case 'nonoptional':
    case 'readonly':
    case 'catch':
      shortenToolFormats(
        def.innerType,
        node.anyOf?.length === 2 && node.anyOf.some(branch => typeof branch === 'object' && branch.type === 'null')
          ? node.anyOf.find(branch => typeof branch === 'object' && branch.type !== 'null')
          : node,
      );
      break;
    case 'pipe':
      // Tool input is described by the first schema of a pipe or transform.
      shortenToolFormats(def.in, node);
      break;
    case 'string': {
      if (!node.format || !node.pattern || node.allOf) return;
      const checks = def.checks?.filter(check => check._zod.def.check === 'string_format') ?? [];
      if (checks.length > 1) return;
      const hint = formatHint(checks[0] ?? source, node);
      if (hint === undefined) return;
      delete node.pattern;
      if (hint) node.description = node.description ? `${node.description} ${hint}` : hint;
    }
  }
}
