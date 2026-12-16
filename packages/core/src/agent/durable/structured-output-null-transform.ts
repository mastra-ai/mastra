import { wrapSchemaWithNullTransform } from '@mastra/schema-compat';
import type { SharedProviderOptions } from '../../llm/model/shared.types';
import { toStandardSchema } from '../../schema';
import { sendsStrictJsonSchema, usesOpenAIStrictJsonSchema } from '../../stream/aisdk/v5/execute';

type StrictModel = Parameters<typeof usesOpenAIStrictJsonSchema>[0];
type AnsweringModel = Parameters<typeof sendsStrictJsonSchema>[1];

/**
 * Mirrors the check in `Agent.#execute`: OpenAI-style strict JSON schema models answer
 * omitted optional fields with `null`, so the live schema must map `null` back to `undefined`.
 */
export function needsNullToUndefined(
  model: StrictModel & { modelId?: string },
  providerOptions?: SharedProviderOptions,
) {
  return (
    model.provider.includes('openai') ||
    Boolean(model.modelId?.includes('openai')) ||
    usesOpenAIStrictJsonSchema(model, providerOptions)
  );
}

/**
 * Whether the structured output a model answers a step with gets its nulls turned into undefined
 * before validation. The primary keeps the provider-name check agents have always applied to it.
 * Any other model converts when that check does for the primary, or when its own request is
 * actually sent as strict json_schema.
 * @param answering - The model that answers the step, after prepareStep and input processors
 * @param primary - The first enabled model of the run's model list, with its merged provider options
 */
export function convertsStructuredOutputNulls({
  answering,
  answeringOptions,
  structuredOutput,
  primary,
}: {
  answering: AnsweringModel;
  answeringOptions: SharedProviderOptions | undefined;
  structuredOutput: Parameters<typeof sendsStrictJsonSchema>[0];
  primary: { model: AnsweringModel; providerOptions: SharedProviderOptions | undefined } | undefined;
}): boolean {
  if (answering === primary?.model) return needsNullToUndefined(answering, answeringOptions);
  return (
    (!!primary && needsNullToUndefined(primary.model, primary.providerOptions)) ||
    sendsStrictJsonSchema(structuredOutput, answering, answeringOptions)
  );
}

/** Builds a live standard schema from a user or persisted JSON Schema, applying the null transform when flagged. */
export function toLiveStructuredOutputSchema<T = unknown>(schema: unknown, nullToUndefined?: boolean) {
  const standard = toStandardSchema<any>(schema as any);
  return (nullToUndefined ? wrapSchemaWithNullTransform(standard) : standard) as ReturnType<typeof toStandardSchema<T>>;
}
