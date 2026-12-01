import type { Validator } from '@cfworker/json-schema';
import type { StandardSchemaV1, StandardJSONSchemaV1 } from '@standard-schema/spec';
import { Ajv } from 'ajv';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import type { JSONSchema7 } from 'json-schema';
import traverse from 'json-schema-traverse';
import type { StandardSchemaWithJSON, StandardSchemaWithJSONProps } from '../standard-schema.types';
import {
  draftFor,
  getLoadedInterpreter,
  isCodeGenerationError,
  isCodeGenerationUnavailable,
  loadInterpreter,
  markCodeGenerationUnavailable,
  pointerToPath,
  toIssues,
  warnDroppedAjvOptions,
} from './json-schema-interpreter';

/**
 * Vendor name for JSON Schema wrapped schemas.
 */
const VENDOR = 'json-schema';

/**
 * Options for creating a Standard Schema from JSON Schema.
 */
export interface JsonSchemaAdapterOptions {
  /**
   * Custom name for the schema (used for error messages).
   */
  name?: string;

  /**
   * Ajv options to customize validation behavior.
   *
   * Ignored, with a warning, in runtimes that forbid code generation from strings (such as Cloudflare
   * Workers), where JSON Schema is validated with `@cfworker/json-schema` instead of Ajv.
   * @see https://ajv.js.org/options.html
   */
  ajvOptions?: ConstructorParameters<typeof Ajv>[0];
}

/**
 * A wrapper class that makes JSON Schema compatible with @standard-schema/spec.
 *
 * This class implements both `StandardSchemaV1` (validation) and `StandardJSONSchemaV1`
 * (JSON Schema conversion) interfaces. Validation is performed using Ajv (Another JSON
 * Schema Validator). In runtimes that forbid code generation from strings (such as Cloudflare
 * Workers), Ajv cannot compile schemas, so `@cfworker/json-schema` validates them instead.
 *
 * @typeParam T - The TypeScript type that the JSON Schema represents
 *
 * @example
 * ```typescript
 * import { toStandardSchema } from '@mastra/schema-compat/adapters/json-schema';
 *
 * const userJsonSchema = {
 *   type: 'object',
 *   properties: {
 *     name: { type: 'string' },
 *     age: { type: 'number', minimum: 0 },
 *   },
 *   required: ['name', 'age'],
 * } as const;
 *
 * const standardSchema = toStandardSchema<{ name: string; age: number }>(userJsonSchema);
 *
 * // Use validation (from StandardSchemaV1)
 * const result = standardSchema['~standard'].validate({ name: 'John', age: 30 });
 *
 * // Get JSON Schema (from StandardJSONSchemaV1)
 * const jsonSchema = standardSchema['~standard'].jsonSchema.output({ target: 'draft-07' });
 * ```
 */
export class JsonSchemaWrapper<Input = unknown, Output = Input> implements StandardSchemaWithJSON<Input, Output> {
  readonly #schema: JSONSchema7;
  readonly #options: JsonSchemaAdapterOptions;
  #ajvValidateCache: ReturnType<Ajv['compile']> | null = null;
  #ajvInstance: Ajv | null = null;
  #interpreterCache: Validator | null = null;

  readonly '~standard': StandardSchemaWithJSONProps<Input, Output>;

  constructor(schema: JSONSchema7, options: JsonSchemaAdapterOptions = {}) {
    this.#schema = schema;
    this.#options = options;

    // Create the ~standard property
    this['~standard'] = {
      version: 1,
      vendor: VENDOR,
      validate: this.#validate.bind(this),
      jsonSchema: {
        input: this.#toJsonSchema.bind(this),
        output: this.#toJsonSchema.bind(this),
      },
    };
  }

  /**
   * Validates a value against the JSON Schema using Ajv.
   *
   * @param value - The value to validate
   * @returns A result object with either the validated value or validation issues
   */
  #validate(value: unknown): StandardSchemaV1.Result<Output> | Promise<StandardSchemaV1.Result<Output>> {
    try {
      if (isCodeGenerationUnavailable()) {
        return this.#validateWithInterpreter(value);
      }
      let validateFn: ReturnType<Ajv['compile']>;
      try {
        validateFn = this.#getAjvValidator();
      } catch (error) {
        if (!isCodeGenerationError(error)) throw error;
        markCodeGenerationUnavailable();
        return this.#validateWithInterpreter(value);
      }
      const result = validateFn(value);

      // Handle async validators (when schema uses $async: true)
      if ((validateFn as any).$async) {
        return (result as Promise<void>)
          .then(() => ({ value: value as Output }))
          .catch(err => {
            const errors = (err as any)?.errors ?? [];
            const issues: StandardSchemaV1.Issue[] = errors.map((e: any) => ({
              message: e.message ?? 'Validation error',
              path: pointerToPath(e.instancePath ?? ''),
            }));
            return { issues };
          });
      }

      if (result) {
        return { value: value as Output };
      }

      // Convert Ajv errors to Standard Schema issues
      const issues: StandardSchemaV1.Issue[] = (validateFn.errors ?? []).map(err => ({
        message: err.message ?? 'Validation error',
        path: pointerToPath(err.instancePath),
      }));

      return { issues };
    } catch (error) {
      // If validation fails unexpectedly, return a validation error
      const message = error instanceof Error ? error.message : 'Unknown validation error';
      return {
        issues: [{ message: `Schema validation error: ${message}` }],
      };
    }
  }

  /**
   * Validates with `@cfworker/json-schema`, for runtimes that cannot compile schemas with Ajv.
   * Synchronous once the interpreter has loaded; on Cloudflare Workers it is loaded at startup.
   */
  #validateWithInterpreter(value: unknown): StandardSchemaV1.Result<Output> | Promise<StandardSchemaV1.Result<Output>> {
    const interpreter = getLoadedInterpreter();
    if (!interpreter) {
      // Only reached in a runtime without code generation that is not Cloudflare Workers, where the
      // interpreter was not preloaded. Callers that require synchronous validation (tool input) reject this.
      return loadInterpreter()
        .then(() => this.#validateWithInterpreter(value))
        .catch(error => {
          const message = error instanceof Error ? error.message : 'Unknown validation error';
          return { issues: [{ message: `Schema validation error: ${message}` }] };
        });
    }
    if (!this.#interpreterCache) {
      warnDroppedAjvOptions(Object.keys(this.#options.ajvOptions ?? {}));
      // The interpreter annotates the schema objects it is given, so give it a copy.
      const schema = JSON.parse(JSON.stringify(this.#schema)) as JSONSchema7;
      this.#interpreterCache = new interpreter.Validator(schema as Record<string, unknown>, draftFor(schema), false);
    }
    const result = this.#interpreterCache.validate(value);
    return result.valid ? { value: value as Output } : { issues: toIssues(result.errors) };
  }

  /**
   * Returns the JSON Schema in the requested target format.
   *
   * Since we're already working with JSON Schema, this is mostly a pass-through.
   * Different targets may require slight modifications in the future.
   *
   * @param options - Options including the target format
   * @returns The JSON Schema as a Record
   */
  #toJsonSchema(options: StandardJSONSchemaV1.Options): Record<string, unknown> {
    const { target } = options;

    // Clone the schema to avoid mutations
    const clonedSchema = JSON.parse(JSON.stringify(this.#schema)) as Record<string, unknown>;

    // Add $schema if not present, based on target
    if (!clonedSchema.$schema) {
      switch (target) {
        case 'draft-07':
          clonedSchema.$schema = 'http://json-schema.org/draft-07/schema#';
          break;
        case 'draft-2020-12':
          clonedSchema.$schema = 'https://json-schema.org/draft/2020-12/schema';
          break;
        case 'openapi-3.0':
          // OpenAPI 3.0 doesn't use $schema
          break;
        default:
          // For unknown targets, don't add $schema
          break;
      }
    }

    if (options?.libraryOptions?.override) {
      const override = options.libraryOptions.override as (ctx: { jsonSchema: traverse.SchemaObject }) => void;
      traverse(clonedSchema, {
        cb: {
          post: schema => {
            override({
              jsonSchema: schema,
            });
          },
        },
      });
    }

    return clonedSchema;
  }

  /**
   * Gets or creates an Ajv validator for the schema.
   * The validator is cached for performance.
   */
  #getAjvValidator(): ReturnType<Ajv['compile']> {
    if (!this.#ajvValidateCache) {
      const is2020 = typeof this.#schema.$schema === 'string' && this.#schema.$schema.includes('2020-12');
      const AjvClass = is2020 ? Ajv2020 : Ajv;
      // Ajv logs the generated source of a schema it fails to compile. When compilation fails because the
      // runtime forbids code generation, the interpreter takes over and that dump is only noise, so errors
      // are held back until compile() returns.
      const heldErrors: unknown[][] = [];
      const ajv: Ajv = new AjvClass({
        allErrors: true,
        strict: false,
        logger: {
          log: (...args: unknown[]) => console.log(...args),
          warn: (...args: unknown[]) => console.warn(...args),
          error: (...args: unknown[]) => heldErrors.push(args),
        },
        ...this.#options.ajvOptions,
      });

      // Ajv ignores `format` (email, uri, date-time, ...) unless the formats are registered,
      // so an invalid value passes validation and Ajv warns about the unknown format.
      addFormats(ajv);

      // addFormats overwrites same-named formats, so reapply the caller's definitions on top.
      for (const [name, format] of Object.entries(this.#options.ajvOptions?.formats ?? {})) {
        if (format !== undefined) ajv.addFormat(name, format);
      }

      this.#ajvInstance = ajv;
      try {
        this.#ajvValidateCache = ajv.compile(this.#schema);
      } catch (error) {
        if (!isCodeGenerationError(error)) heldErrors.forEach(args => console.error(...args));
        throw error;
      }
      heldErrors.forEach(args => console.error(...args));
    }
    return this.#ajvValidateCache;
  }

  /**
   * Returns the original JSON Schema.
   */
  getSchema(): JSONSchema7 {
    return this.#schema;
  }

  /**
   * Returns the Ajv instance used for validation.
   * Useful for advanced use cases like adding custom formats or keywords.
   *
   * @throws In runtimes that forbid code generation from strings (such as Cloudflare Workers), where
   * schemas are validated with `@cfworker/json-schema` and there is no Ajv instance.
   */
  getAjv(): Ajv {
    const unavailable = new Error(
      'getAjv() is unavailable: this runtime forbids code generation from strings (for example Cloudflare Workers), so @mastra/schema-compat validates JSON Schema with @cfworker/json-schema instead of Ajv.',
    );
    if (isCodeGenerationUnavailable()) throw unavailable;
    try {
      // Ensure the validator is created (which creates the Ajv instance)
      this.#getAjvValidator();
    } catch (error) {
      if (!isCodeGenerationError(error)) throw error;
      markCodeGenerationUnavailable();
      throw unavailable;
    }
    return this.#ajvInstance!;
  }
}

/**
 * Wraps a JSON Schema to implement the full @standard-schema/spec interface.
 *
 * This function creates a wrapper that implements both `StandardSchemaV1` (validation)
 * and `StandardJSONSchemaV1` (JSON Schema conversion) interfaces. Validation is performed
 * using Ajv (Another JSON Schema Validator), or with `@cfworker/json-schema` in runtimes that
 * forbid code generation from strings (such as Cloudflare Workers).
 *
 * @typeParam T - The TypeScript type that the JSON Schema represents
 * @param schema - The JSON Schema to wrap
 * @param options - Optional configuration options
 * @returns A wrapper implementing StandardSchemaWithJSON
 *
 * @example
 * ```typescript
 * import { toStandardSchema } from '@mastra/schema-compat/adapters/json-schema';
 *
 * const userSchema = {
 *   type: 'object',
 *   properties: {
 *     name: { type: 'string' },
 *     age: { type: 'number' },
 *   },
 *   required: ['name'],
 * } as const;
 *
 * type User = { name: string; age?: number };
 *
 * const standardSchema = toStandardSchema<User>(userSchema);
 *
 * // Validate data
 * const result = standardSchema['~standard'].validate({ name: 'John' });
 *
 * // Get JSON Schema
 * const jsonSchema = standardSchema['~standard'].jsonSchema.output({ target: 'draft-07' });
 * ```
 */
export function toStandardSchema<T = unknown>(
  schema: JSONSchema7,
  options?: JsonSchemaAdapterOptions,
): JsonSchemaWrapper<T, T> {
  return new JsonSchemaWrapper<T, T>(schema, options);
}
