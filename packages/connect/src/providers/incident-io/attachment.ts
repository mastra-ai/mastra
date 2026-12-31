// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { z } from 'zod';

export const alertAttachmentSchema = z
  .object({
    id: z.string(),
    alert_id: z.string().nullish(),
    alert_group_id: z.string().nullish(),
    title: z.string(),
    url: z.string(),
    created_at: z.string(),
  })
  .passthrough();

export const incidentAttachmentSchema = z
  .object({
    id: z.string(),
    incident_id: z.string(),
    resource: z
      .object({ external_id: z.string(), permalink: z.string(), resource_type: z.string(), title: z.string() })
      .passthrough(),
  })
  .passthrough();

export const attachmentResourceTypes = [
  'pager_duty_incident',
  'opsgenie_alert',
  'datadog_monitor_alert',
  'github_pull_request',
  'gitlab_merge_request',
  'sentry_issue',
  'jira_issue',
  'jsm_alert',
  'atlassian_statuspage_incident',
  'zendesk_ticket',
  'google_calendar_event',
  'outlook_calendar_event',
  'slack_file',
  'salesforce_case',
  'pylon_issue',
  'arbitrary_url',
  'statuspage_incident',
] as const;
