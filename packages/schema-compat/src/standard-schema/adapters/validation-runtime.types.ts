import type { Ajv } from 'ajv';
import type { JSONSchema7 } from 'json-schema';

export type AjvOptions = ConstructorParameters<typeof Ajv>[0];

/** The part of an Ajv error the JSON Schema adapter reads. */
export interface ValidationError {
  instancePath: string;
  message?: string;
}

/** The part of an Ajv validate function the JSON Schema adapter reads. */
export interface ValidateFunction {
  (value: unknown): unknown;
  errors?: ValidationError[] | null;
  $async?: boolean;
}

export interface CompiledSchema {
  validate: ValidateFunction;
  /** The Ajv instance that compiled the schema. Throws where Ajv is not available. */
  getAjv(): Ajv;
}

/**
 * Contract of `@mastra/schema-compat/validation-runtime`. Each runtime implements it once and
 * `package.json` export conditions pick the implementation: Ajv by default, an interpreter under
 * the `workerd` condition.
 */
export type Compile = (schema: JSONSchema7, ajvOptions?: AjvOptions) => CompiledSchema;

/**
 * Throws when the runtime cannot honour `ajvOptions`. Called when a schema is wrapped, so a Worker that
 * relies on Ajv customization fails where the schema is defined instead of validating more loosely.
 */
export type AssertSupported = (ajvOptions?: AjvOptions) => void;
