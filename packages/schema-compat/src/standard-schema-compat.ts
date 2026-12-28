/**
 * Standard Schema compatibility utilities
 *
 * This module provides utilities to apply provider-specific schema transformations
 * to StandardSchemaWithJSON types, particularly for OpenAI compatibility.
 */

import { isOpenAICompatibleModel, OpenAISchemaCompatLayer } from './provider-compats/openai';
import type { OpenAISchemaCompatOptions } from './provider-compats/openai';
import { OpenAIReasoningSchemaCompatLayer } from './provider-compats/openai-reasoning';
import type { StandardSchemaWithJSON } from './standard-schema/standard-schema.types';
import type { ModelInformation } from './types';
import { isZodType } from './utils';

/**
 * Extracts the underlying Zod schema from a schema value.
 *
 * Handles both:
 * - Raw Zod schemas (z.object(...))
 * - StandardSchemaWithJSON wrappers that preserve Zod methods via prototype
 *
 * @param schema - The schema to extract from
 * @returns The underlying Zod schema, or null if not a Zod schema
 */
export function extractZodSchema(schema: unknown): unknown {
  if (!isZodType(schema)) {
    return null;
  }

  // Both raw Zod schemas and StandardSchemaWithJSON wrappers pass isZodType
  // check due to prototype chain preservation. We can treat them the same.
  return schema;
}

/**
 * Applies OpenAI schema compatibility transforms to a schema.
 *
 * The JSON Schema follows OpenAI's rules for the request: strict rules by default (every field required, optional
 * fields nullable, objects closed), or with `{ strict: false }` only what OpenAI rejects in every mode is changed.
 * Validation still checks the original schema.
 *
 * @param schema - The schema to process (raw Zod or StandardSchemaWithJSON)
 * @param modelInfo - Information about the target model
 * @param options - `strict: false` for a request that is not sent in strict mode
 * @returns The processed schema as StandardSchemaWithJSON, or original if not applicable
 *
 * @example
 * ```typescript
 * const schema = z.object({
 *   name: z.string(),
 *   age: z.number().optional(), // Sent as required and nullable; null is read as undefined
 * });
 *
 * const processed = applyOpenAICompatTransforms(schema, {
 *   provider: 'openai',
 *   modelId: 'gpt-4',
 *   supportsStructuredOutputs: false,
 * });
 * ```
 */
export function applyOpenAICompatTransforms<T>(
  schema: T,
  modelInfo: ModelInformation,
  options?: OpenAISchemaCompatOptions,
): T | StandardSchemaWithJSON {
  // Only apply to OpenAI models
  if (!isOpenAICompatibleModel(modelInfo)) {
    return schema;
  }

  // Extract underlying Zod schema (works with both raw Zod and StandardSchemaWithJSON)
  const zodSchema = extractZodSchema(schema);
  if (!zodSchema) {
    // Not a Zod schema, return unchanged
    return schema;
  }

  // Use the same reasoning-model detection as the layers, so Azure deployment names like `my-o3-deployment` match
  const reasoningLayer = new OpenAIReasoningSchemaCompatLayer(modelInfo, options);
  const compatLayer = reasoningLayer.isReasoningModel()
    ? reasoningLayer
    : new OpenAISchemaCompatLayer(modelInfo, options);

  if (!compatLayer.shouldApply()) {
    // Compat layer determined it's not needed
    return schema;
  }

  // Validation reads null for a left-out optional field as undefined, then checks the original schema.
  return compatLayer.processToCompatSchema(zodSchema as any);
}

/**
 * Applies OpenAI compat transforms to all tools in a toolset.
 *
 * Processes each tool's inputSchema (if present) with OpenAI compatibility transforms.
 *
 * @param tools - The toolset to process
 * @param modelInfo - Information about the target model
 * @param options - `strict: false` for a request that is not sent in strict mode
 * @returns The processed toolset with transformed schemas
 *
 * @example
 * ```typescript
 * const tools = {
 *   getTodo: {
 *     inputSchema: z.object({
 *       id: z.string(),
 *       includeCompleted: z.boolean().optional(), // Required and nullable under strict rules
 *     }),
 *     execute: async (input) => { ... },
 *   },
 * };
 *
 * const processed = applyOpenAICompatToTools(tools, {
 *   provider: 'openai',
 *   modelId: 'gpt-4',
 *   supportsStructuredOutputs: false,
 * });
 * ```
 */
export function applyOpenAICompatToTools<T extends Record<string, any>>(
  tools: T | undefined,
  modelInfo: ModelInformation,
  options?: OpenAISchemaCompatOptions,
): T | undefined {
  if (!tools) {
    return tools;
  }

  const transformedTools: Record<string, any> = {};

  for (const [name, tool] of Object.entries(tools)) {
    if (tool.inputSchema) {
      // Apply transforms to the tool's input schema
      const processedSchema = applyOpenAICompatTransforms(tool.inputSchema, modelInfo, options);

      transformedTools[name] = {
        ...tool,
        inputSchema: processedSchema,
      };
    } else {
      // No schema, pass through unchanged
      transformedTools[name] = tool;
    }
  }

  return transformedTools as T;
}
