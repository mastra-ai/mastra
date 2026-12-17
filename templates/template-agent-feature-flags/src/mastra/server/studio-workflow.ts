import type { RequestContext } from '@mastra/core/request-context';
import { z } from 'zod';
import type { FlagSubject } from '../core/feature-flags/resolver.ts';

type StudioWorkflowDenial = { status: 400 | 403; error: string };

export interface StudioWorkflowPolicy {
  inputSchema: z.ZodType;
  initialStateSchema?: z.ZodType;
  prepare?: (execution: {
    user: FlagSubject;
    exampleProfile?: FlagSubject;
    requestContext: RequestContext;
    signal: AbortSignal;
  }) => StudioWorkflowDenial | void | Promise<StudioWorkflowDenial | void>;
}

export type StudioWorkflowPolicies = Readonly<Record<string, StudioWorkflowPolicy>>;

const emptyStateSchema = z.strictObject({});

export function studioWorkflowStreamSchema({
  inputSchema,
  initialStateSchema = emptyStateSchema,
}: StudioWorkflowPolicy) {
  return z.strictObject({
    // Keep the original values so Mastra can apply workflow schema transformations on execution.
    inputData: z.unknown().refine(async value => (await inputSchema.safeParseAsync(value)).success),
    initialState: z
      .unknown()
      .refine(async value => (await initialStateSchema.safeParseAsync(value)).success)
      .optional(),
    requestContext: z.strictObject({ exampleProfile: z.string().optional() }).optional(),
    resourceId: z.string().optional(),
    // Studio can hide more detail. Correlation IDs and release tags are assigned by the server.
    tracingOptions: z
      .strictObject({ hideInput: z.boolean().optional(), hideOutput: z.boolean().optional() })
      .optional(),
    perStep: z.boolean().optional(),
    // Studio previews suspensions without exposing a resume endpoint.
    closeOnSuspend: z
      .boolean()
      .optional()
      .transform(() => true),
  });
}
