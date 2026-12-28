import { z } from 'zod/v4';
import { toStandardSchema, standardSchemaToJSONSchema } from '../../schema';

/**
 * The decision a caller returns for a tool call that requires approval.
 *
 * Both the streaming `tool-call-approval` chunk (`resumeSchema`) and the
 * persisted approval tool metadata advertise this schema, so it lives here as
 * the single source of truth: the plain loop and the durable/evented tool-call
 * steps all publish it, and a consumer must see the same schema no matter
 * which engine ran the agent.
 */
const approvalSchema = toStandardSchema(
  z.object({
    approved: z
      .boolean()
      .describe('Controls if the tool call is approved or not, should be true when approved and false when declined'),
    reason: z
      .string()
      .optional()
      .describe('Optional explanation for the decision, surfaced to the model when the tool call is declined'),
  }),
);

/**
 * `approvalSchema` serialised the way chunks and metadata carry it. Computed
 * once because `standardSchemaToJSONSchema` is deterministic, so every engine
 * publishes byte-identical JSON.
 */
export const approvalResumeSchema = JSON.stringify(standardSchemaToJSONSchema(approvalSchema));

/**
 * A suspension's `resumeSchema` (JSON string, JSON Schema object or Standard Schema)
 * as a plain JSON Schema object that can be stored in the run snapshot.
 */
export function toResumeJsonSchema(schema: unknown): Record<string, unknown> | undefined {
  if (typeof schema === 'string') {
    try {
      return JSON.parse(schema);
    } catch {
      return undefined;
    }
  }
  if (!schema || typeof schema !== 'object') return undefined;
  if ('~standard' in schema)
    return standardSchemaToJSONSchema(toStandardSchema(schema as any)) as Record<string, unknown>;
  return schema as Record<string, unknown>;
}
