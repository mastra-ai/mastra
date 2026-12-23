import { pendingModelFallbackSchema as corePendingModelFallbackSchema } from '@mastra/core/llm/reasoning';
import { z } from 'zod';

export {
  MODEL_FALLBACK_PART_TYPE,
  MODEL_FALLBACK_STATE_KEY,
  modelFallbackNoticeText,
  parseModelFallbackPart,
} from '@mastra/core/llm/reasoning';
export type {
  ModelFallback,
  ModelFallbackPartData,
  ModelFallbackReason,
  ModelRouteFailure,
} from '@mastra/core/llm/reasoning';

// Only the SDK reads `routeEntryIds`, so the SDK declares it: an older `@mastra/core` in the
// peer range would strip a field its own schema does not know.
export const pendingModelFallbackSchema = corePendingModelFallbackSchema.extend({
  // Set when a host owns the route: the ids of its entries, in order. Host entry ids are
  // model ids, so two routes of one thread can share them; the list tells the routes apart.
  routeEntryIds: z.array(z.string()).optional(),
});

export type PendingModelFallback = z.infer<typeof pendingModelFallbackSchema>;

export function parsePendingModelFallback(value: unknown): PendingModelFallback | null {
  return pendingModelFallbackSchema.safeParse(value).data ?? null;
}
