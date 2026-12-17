import { z } from 'zod/v4';

/** A snapshot-scoped accessibility ref. Its format belongs to the provider, which rejects refs it cannot resolve. */
export const accessibilityRefSchema = z
  .string()
  .min(1)
  .max(256)
  .describe('Node ref from the most recent accessibility tree read, passed back exactly as shown');
