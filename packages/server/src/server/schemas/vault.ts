import { z } from 'zod';

export const submitVaultRequestBodySchema = z.object({
  ticket: z.string().min(1).max(32_768),
  values: z.record(z.string(), z.string().min(1).max(16_384)),
  hosts: z.array(z.string()).min(1).max(10).optional(),
});

export const submitVaultRequestResponseSchema = z.object({
  grantId: z.string(),
  hosts: z.array(z.string()),
});
