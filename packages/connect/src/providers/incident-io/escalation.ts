// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { z } from 'zod';

const namedSchema = z.object({ id: z.string(), name: z.string() }).passthrough();

export const escalationSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    description: z.string().nullish(),
    status: z.string(),
    urgency: namedSchema.nullish(),
    escalation_path_id: z.string().nullish(),
    creator: z.object({}).passthrough(),
    events: z
      .array(z.object({ id: z.string(), event: z.string(), occurred_at: z.string() }).passthrough())
      .describe('What happened to the page, including who was notified and who acknowledged it.'),
    related_alerts: z.array(z.object({ id: z.string(), title: z.string(), status: z.string() }).passthrough()),
    related_incidents: z.array(z.object({ id: z.string(), name: z.string(), reference: z.string() }).passthrough()),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .passthrough();

export const escalationPathSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    current_responders: z.array(namedSchema).nullish().describe('Who the path would page now.'),
    path: z
      .array(z.object({ id: z.string(), type: z.string() }).passthrough())
      .describe('The steps of the path, in order.'),
    team_ids: z.array(z.string()).nullish(),
  })
  .passthrough();
