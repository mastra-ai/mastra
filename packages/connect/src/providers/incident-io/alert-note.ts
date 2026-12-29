// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { z } from 'zod';

export const alertNoteSchema = z
  .object({
    id: z.string(),
    alert_id: z.string().nullable().optional(),
    alert_group_id: z.string().nullable().optional(),
    content: z.string().describe('Markdown body of the note.'),
    created_at: z.string(),
    updated_at: z.string(),
    last_edited_at: z.string().nullable().optional(),
    creator: z
      .object({
        api_key: z.object({ id: z.string(), name: z.string() }).passthrough().optional(),
        user: z.object({ id: z.string(), name: z.string() }).passthrough().optional(),
      })
      .passthrough(),
    images: z
      .array(z.object({ id: z.string(), url: z.string() }).passthrough())
      .describe('Images in the note. Each URL is valid for 10 minutes.'),
  })
  .passthrough();

export const alertNoteResponseSchema = z.object({ alert_note: alertNoteSchema }).passthrough();

export const alertNoteContent = z.string().min(1).describe('Markdown body of the note.');

export const alertNoteId = z.string().min(1).describe('The ID of the alert note.');
