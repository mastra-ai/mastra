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
    integrationId: z.enum(['github', 'gitlab', 'linear', 'jira', 'incidentio', 'vanta']),
    trackedCardId: identity.optional(),
    vanta: z
      .object({
        id: identity,
        name: z.string(),
        title: z.string(),
        description: z.string().nullable(),
        url: z.string().nullable(),
        state: z.literal('open'),
        severity: z.string().nullable(),
        packageIdentifier: z.string().nullable(),
        fixable: z.boolean().nullable(),
        remediateBy: z.string().nullable(),
        labels: z.array(z.string()),
        createdAt: z.string(),
      })
      .optional(),
    jira: z
      .object({
        id: identity,
        identifier: identity,
        title: z.string(),
        url: z.string(),
        state: z.string(),
        stateType: z.string(),
        priorityLabel: z.string(),
        assignee: z.string().nullable(),
        author: z.string().nullable(),
        project: z.string().nullable(),
        site: z.string().nullable(),
        labels: z.array(z.string()),
        createdAt: z.string(),
        updatedAt: z.string(),
        sourceId: identity,
      })
      .optional(),
    incidentio: z
      .object({
        id: identity,
        identifier: identity,
        title: z.string(),
        url: z.string(),
        state: z.string(),
        stateType: z.string(),
        priorityLabel: z.string(),
        assignee: z.string().nullable(),
        author: z.string().nullable(),
        incident: z.string().nullable(),
        labels: z.array(z.string()),
        createdAt: z.string(),
        updatedAt: z.string(),
        sourceId: identity,
      })
      .optional(),
    linear: z
      .object({
        id: identity,
        identifier: identity,
        title: z.string(),
        url: z.string(),
        state: z.string(),
        stateType: z.string(),
        priorityLabel: z.string(),
        assignee: z.string().nullable(),
        creator: z.string().nullable(),
        team: z.string().nullable(),
        labels: z.array(z.string()),
        createdAt: z.string(),
        updatedAt: z.string(),
        sourceId: identity.nullish(),
        projectId: identity.nullish(),
        connect: z.boolean(),
      })
      .optional(),
    gitlab: z
      .object({
        projectPath: identity,

        actorId: z.number().optional(),
        authorId: z.number().optional(),
        labelColors: z.record(z.string(), z.string()),
        headUpdate: z.boolean(),
        commitTimestamp: z.string().optional(),
        labels: z.object({ previous: z.array(identity), current: z.array(identity) }).optional(),
        assignees: z.object({ previous: z.array(identity), current: z.array(identity) }).optional(),
      })
      .optional(),
    reconciliation: z.enum(['issues', 'open', 'merge_close']).optional(),
    installationId: identity,
    sourceId: identity,
    kind: z.enum(['issue', 'pull-request', 'vulnerability']),
    pullRequest: z
      .object({
        headBranch: z.string(),
        baseBranch: z.string(),
        headSha: z.string().optional(),
        headRepositoryId: z.number().nullable().optional(),
        tracked: z.boolean().optional(),
        draft: z.boolean(),
        merged: z.boolean(),
        requestedReviewers: z.array(identity),
        closingIssues: z.array(z.number().int().positive()),
      })
      .optional(),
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
        action: z.enum([
          'opened',
          'reopened',
          'closed',
          'edited',
          'assigned',
          'unassigned',
          'labeled',
          'unlabeled',
          'synchronize',
          'review_requested',
        ]),
        label: z.string().optional(),
        assignee: identity.optional(),
        reviewer: identity.optional(),
        actor: z.object({ login: identity, type: z.string().optional() }),
        titleChanged: z.boolean(),
        bodyChanged: z.boolean(),
      })
      .optional(),
  })
  .refine(event =>
    event.trackedCardId
      ? ['gitlab', 'linear', 'jira', 'incidentio'].includes(event.integrationId) &&
        !event.gitlab &&
        !event.change &&
        event.targets.length === 1
      : (event.integrationId === 'gitlab') === Boolean(event.gitlab),
  )
  .refine(event => !event.vanta || (event.integrationId === 'vanta' && event.vanta.id === event.externalId))
  .refine(event => (event.integrationId === 'vanta') === (event.kind === 'vulnerability'))
  .refine(event => (event.integrationId === 'incidentio' && !event.trackedCardId) === Boolean(event.incidentio))
  .refine(event => (event.integrationId === 'jira' && !event.trackedCardId) === Boolean(event.jira))
  .refine(event => (event.integrationId === 'linear' && !event.trackedCardId) === Boolean(event.linear))
  .refine(event => (event.kind === 'pull-request' && !event.trackedCardId) === Boolean(event.pullRequest))
  .refine(event => Buffer.byteLength(JSON.stringify(event)) <= 256 * 1024, 'Intake observation too large');

export type IntakeEvent = z.infer<typeof intakeEvent>;
export type IntakeTarget = z.infer<typeof intakeTarget>;

export class IntakeAcceptanceError extends Error {
  constructor() {
    super('Intake acceptance unavailable');
  }
}
