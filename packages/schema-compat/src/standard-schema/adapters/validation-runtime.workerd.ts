import { Validator } from '@cfworker/json-schema';
import type { OutputUnit, Schema } from '@cfworker/json-schema';
import type { JSONSchema7 } from 'json-schema';
import type { AssertSupported, Compile, ValidateFunction, ValidationError } from './validation-runtime.types';

/**
 * JSON Schema validation runtime for Cloudflare Workers, selected by the `workerd` export condition.
 *
 * Ajv compiles every schema with `new Function`, which Workers forbid while handling a request, so
 * this runtime validates with `@cfworker/json-schema`, an interpreter. There is no Ajv instance here:
 * `ajvOptions` and `getAjv()` throw instead of validating more loosely than the caller asked for.
 */
const AJV_UNAVAILABLE =
  'Ajv is not available on Cloudflare Workers, where @mastra/schema-compat validates JSON Schema with @cfworker/json-schema.';

/** Picks the draft the same way the Ajv runtime picks its class: an explicit `$schema`, draft-07 otherwise. */
function draftFor(schema: JSONSchema7): '4' | '7' | '2019-09' | '2020-12' {
  const declared = typeof schema.$schema === 'string' ? schema.$schema : '';
  if (declared.includes('2020-12')) return '2020-12';
  if (declared.includes('2019-09')) return '2019-09';
  if (declared.includes('draft-04')) return '4';
  return '7';
}

function decodeUri(pointer: string): string {
  try {
    return decodeURI(pointer);
  } catch {
    return pointer;
  }
}

/**
 * Maps interpreter errors to Ajv-shaped errors, keeping only the most specific ones as Ajv does.
 * The interpreter also reports a summary for every enclosing keyword ("A subschema had errors."); those
 * are dropped when a deeper error exists. A `false` schema (e.g. `additionalProperties: false`) is
 * reported by its parent keyword, so its bare "False boolean schema." child is dropped.
 */
function toValidationErrors(errors: readonly OutputUnit[]): ValidationError[] {
  const units = errors.filter((unit, index) => !(unit.keyword === 'false' && index > 0));

  // Every keyword location that has a deeper error below it. Collected in one pass, because input with
  // thousands of invalid items produces thousands of errors and comparing each against all the others
  // would cost quadratic CPU time.
  const enclosing = new Set<string>();
  for (const { keywordLocation } of units) {
    for (let slash = keywordLocation.lastIndexOf('/'); slash > 0; slash = keywordLocation.lastIndexOf('/', slash - 1)) {
      const parent = keywordLocation.slice(0, slash);
      if (enclosing.has(parent)) break;
      enclosing.add(parent);
    }
  }

  return units
    .filter(unit => !enclosing.has(unit.keywordLocation))
    .map(unit => {
      // The interpreter reports locations as URI fragments ("#/items/0"); Ajv as JSON Pointers ("/items/0").
      const location = decodeUri(unit.instanceLocation);
      return {
        instancePath: location.startsWith('#') ? location.slice(1) : location,
        message: unit.error,
        ...toAjvKeyword(unit),
      };
    });
}

/**
 * Recovers Ajv's `keyword`/`params` for `required` and `type` errors. The interpreter only
 * reports them in its message, which it builds from the schema, never from the instance value.
 */
function toAjvKeyword(unit: OutputUnit): Pick<ValidationError, 'keyword' | 'params'> {
  if (unit.keyword === 'required') {
    const missingProperty = /required property "(.*)"\.$/.exec(unit.error)?.[1];
    return missingProperty === undefined
      ? { keyword: 'required' }
      : { keyword: 'required', params: { missingProperty } };
  }
  if (unit.keyword === 'type') {
    const type = /Expected "([^"]+)"\.$/.exec(unit.error)?.[1];
    return type === undefined ? { keyword: 'type' } : { keyword: 'type', params: { type } };
  }
  return {};
}

export const assertSupported: AssertSupported = ajvOptions => {
  if (ajvOptions !== undefined) {
    throw new Error(`ajvOptions are not supported. ${AJV_UNAVAILABLE}`);
  }
};

export const compile: Compile = (schema, ajvOptions) => {
  assertSupported(ajvOptions);
  if ((schema as { $async?: unknown }).$async === true) {
    throw new Error(`Schemas with $async are not supported. ${AJV_UNAVAILABLE}`);
  }

  // The interpreter annotates the schema objects it is given, so give it a copy.
  const draft = draftFor(schema);
  const validator = new Validator(JSON.parse(JSON.stringify(schema)) as Schema, draft, false);
  const validate: ValidateFunction = value => {
    let result;
    try {
      result = validator.validate(value);
    } catch (error) {
      // The interpreter merges error lists with a spread, which overflows the call stack once input
      // produces tens of thousands of errors. Stop at the first error instead of failing to report any.
      if (!(error instanceof RangeError)) throw error;
      result = new Validator(JSON.parse(JSON.stringify(schema)) as Schema, draft, true).validate(value);
    }
    validate.errors = result.valid ? null : toValidationErrors(result.errors);
    return result.valid;
  };

  return {
    validate,
    getAjv: () => {
      throw new Error(`getAjv() is not supported. ${AJV_UNAVAILABLE}`);
    },
  };
};
