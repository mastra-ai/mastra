import { z } from 'zod';

export const vaultRequestIdPathParams = z.object({
  requestId: z.string(),
});

export const submitVaultRequestBodySchema = z.object({
  values: z.record(z.string(), z.string().min(1).max(16_384)),
  hosts: z.array(z.string()).min(1).max(10).optional(),
});

export const vaultRequestResponseSchema = z.object({
  id: z.string(),
  agentId: z.string().optional(),
  toolName: z.string().optional(),
  label: z.string(),
  reason: z.string().optional(),
  hosts: z.array(z.string()),
  fields: z.array(z.object({ name: z.string(), label: z.string().optional(), secret: z.boolean().optional() })),
  status: z.enum(['pending', 'submitting', 'fulfilled', 'declined', 'expired']),
  createdAt: z.date(),
  expiresAt: z.date(),
  grantId: z.string().optional(),
});
