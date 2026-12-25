import { z } from 'zod';

const identity = z.string().min(1).max(512);

// A source can be linked more than once. Never expand an accepted observation
// to links which did not exist when the provider delivered it.
export const intakeTarget = z.object({
  orgId: identity,
  projectId: identity,
  linkId: identity,
  connectionId: identity,
});

export const intakeEvent = z
  .object({
    integrationId: z.literal('github'),
    installationId: identity,
    sourceId: identity,
    kind: z.literal('issue'),
    externalId: identity,
    deliveryId: identity,
    targets: z
      .array(intakeTarget)
      .min(1)
      .max(128)
      .refine(rows => rows.every(row => row.orgId === rows[0]?.orgId)),
    revision: z.string().datetime({ offset: true }).optional(),
    item: z.object({
      title: z.string().optional(),
      url: z.string().optional(),
      author: z.string().optional(),
      createdAt: z.string().optional(),
      state: z.enum(['open', 'closed']).optional(),
      stateReason: z.string().optional(),
      assignees: z.array(z.string()).optional(),
      labels: z.array(z.string()).optional(),
    }),
    change: z
      .object({
        action: z.enum(['opened', 'reopened', 'closed', 'edited', 'assigned', 'unassigned', 'labeled', 'unlabeled']),
        actor: z.object({ login: identity, type: z.string().optional() }),
        titleChanged: z.boolean(),
        bodyChanged: z.boolean(),
      })
      .optional(),
  })
  .refine(event => Buffer.byteLength(JSON.stringify(event)) <= 256 * 1024, 'Intake observation too large');

export type IntakeEvent = z.infer<typeof intakeEvent>;
export type IntakeTarget = z.infer<typeof intakeTarget>;
