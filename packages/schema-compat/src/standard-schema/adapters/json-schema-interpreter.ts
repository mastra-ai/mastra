import type { StandardSchemaV1 } from '@standard-schema/spec';
import type { JSONSchema7 } from 'json-schema';

/**
 * JSON Schema validation without code generation, for runtimes that forbid it (Cloudflare Workers).
 *
 * Ajv compiles every schema into a function with `new Function`. Workers allow that while the Worker
 * starts and forbid it while it handles a request, so a probe at startup says "allowed" and is no use.
 * Instead the adapter tries `ajv.compile()` and, when it throws the code-generation error, switches to
 * `@cfworker/json-schema` (an interpreter) for the rest of the process.
 */

type CfWorkerModule = typeof import('@cfworker/json-schema');
type CfWorkerDraft = '4' | '7' | '2019-09' | '2020-12';

let codeGenerationUnavailable = false;
let interpreterModule: CfWorkerModule | undefined;
let interpreterLoad: Promise<CfWorkerModule> | undefined;
const warnedOptionSets = new Set<string>();

/** Whether `error` is the error a runtime throws when it forbids code generation from strings. */
export function isCodeGenerationError(error: unknown): boolean {
  return (
    error instanceof EvalError ||
    (error instanceof Error && /code generation from strings disallowed/i.test(error.message))
  );
}

export function isCodeGenerationUnavailable(): boolean {
  return codeGenerationUnavailable;
}

/** Records that this process cannot compile schemas, so later schemas skip Ajv. */
export function markCodeGenerationUnavailable(): void {
  codeGenerationUnavailable = true;
  void loadInterpreter().catch(() => {});
}

/**
 * Imported lazily so Node never loads it, and because it reads `self.location` at import time, which
 * throws in some browser worker locations.
 */
export function loadInterpreter(): Promise<CfWorkerModule> {
  interpreterLoad ??= import('@cfworker/json-schema').then(
    module => {
      interpreterModule = module;
      return module;
    },
    error => {
      // Let a later call retry the import instead of failing forever.
      interpreterLoad = undefined;
      throw error;
    },
  );
  return interpreterLoad;
}

export function getLoadedInterpreter(): CfWorkerModule | undefined {
  return interpreterModule;
}

// Tool input is validated synchronously, so the interpreter must already be loaded when the first
// request fails to compile. Workers report this user agent; this only warms the module, detection
// still comes from the compile failure.
if ((globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent === 'Cloudflare-Workers') {
  void loadInterpreter().catch(() => {});
}

/** Picks the draft the same way the Ajv path picks its class: 2020-12 explicitly, draft-07 otherwise. */
export function draftFor(schema: JSONSchema7): CfWorkerDraft {
  const declared = typeof schema.$schema === 'string' ? schema.$schema : '';
  if (declared.includes('2020-12')) return '2020-12';
  if (declared.includes('2019-09')) return '2019-09';
  if (declared.includes('draft-04')) return '4';
  return '7';
}

/** Converts a JSON Pointer (e.g. "/foo/0/bar", or "#/foo/0/bar") to a Standard Schema path. */
export function pointerToPath(pointer: string): Array<PropertyKey> {
  const withoutHash = pointer.startsWith('#') ? pointer.slice(1) : pointer;
  if (withoutHash === '') return [];
  return withoutHash
    .slice(1)
    .split('/')
    .map(part => {
      const num = parseInt(part, 10);
      if (!isNaN(num) && String(num) === part) return num;
      return part.replace(/~1/g, '/').replace(/~0/g, '~');
    });
}

function decodeUri(pointer: string): string {
  try {
    return decodeURI(pointer);
  } catch {
    return pointer;
  }
}

type OutputUnit = { keyword: string; keywordLocation: string; instanceLocation: string; error: string };

/**
 * Maps interpreter errors to Standard Schema issues, keeping only the most specific errors as Ajv does.
 * The interpreter also reports a summary for every enclosing keyword ("A subschema had errors."); those
 * are dropped when a deeper error exists. A `false` schema (e.g. `additionalProperties: false`) is
 * reported by its parent keyword, so its bare "False boolean schema." child is dropped.
 */
export function toIssues(errors: readonly OutputUnit[]): StandardSchemaV1.Issue[] {
  const units = errors.filter((unit, index) => !(unit.keyword === 'false' && index > 0));
  return units
    .filter(unit => !units.some(other => other.keywordLocation.startsWith(`${unit.keywordLocation}/`)))
    .map(unit => ({ message: unit.error, path: pointerToPath(decodeUri(unit.instanceLocation)) }));
}

/** Warns once per distinct set of dropped Ajv options. */
export function warnDroppedAjvOptions(optionKeys: string[]): void {
  if (optionKeys.length === 0) return;
  const key = [...optionKeys].sort().join(', ');
  if (warnedOptionSets.has(key)) return;
  warnedOptionSets.add(key);
  console.warn(
    `[@mastra/schema-compat] This runtime forbids code generation from strings (e.g. Cloudflare Workers), so JSON Schema is validated with @cfworker/json-schema instead of Ajv. Ignoring ajvOptions: ${key}.`,
  );
}
