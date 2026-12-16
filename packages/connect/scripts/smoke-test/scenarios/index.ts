import type { Scenario } from '../scenario.js';
import { anthropicScenario } from './anthropic.js';
import { clerkScenario } from './clerk.js';
import { confluenceScenario } from './confluence.js';
import { discordScenario } from './discord.js';
import { elevenlabsScenario } from './elevenlabs.js';
import { exaScenario } from './exa.js';
import { figmaScenario } from './figma.js';
import { firefliesScenario } from './fireflies.js';
import { githubScenario } from './github.js';
import { gitlabScenario } from './gitlab.js';
import { googleAnalyticsScenario } from './google-analytics.js';
import { googleCalendarScenario } from './google-calendar.js';
import { googleDocsScenario } from './google-docs.js';
import { googleDriveScenario } from './google-drive.js';
import { googleMailScenario } from './google-mail.js';
import { googleSheetScenario } from './google-sheet.js';
import { hubspotScenario } from './hubspot.js';
import { incidentIoScenario } from './incident-io.js';
import { jiraScenario } from './jira.js';
import { linearScenario } from './linear.js';
import { microsoftExcelScenario } from './microsoft-excel.js';
import { microsoftPowerpointScenario } from './microsoft-powerpoint.js';
import { microsoftTeamsScenario } from './microsoft-teams.js';
import { microsoftWordScenario } from './microsoft-word.js';
import { notionScenario } from './notion.js';
import { oneDriveScenario } from './one-drive.js';
import { openaiScenario } from './openai.js';
import { outlookScenario } from './outlook.js';
import { posthogScenario } from './posthog.js';
import { resendScenario } from './resend.js';
import { sendgridScenario } from './sendgrid.js';
import { sharepointOnlineScenario } from './sharepoint-online.js';
import { slackScenario } from './slack.js';
import { snowflakeScenario } from './snowflake.js';
import { stripeScenario } from './stripe.js';
import { supabaseScenario } from './supabase.js';
import { twitterScenario } from './twitter-v2.js';
import { workdayOauthScenario } from './workday-oauth.js';
import { workosScenario } from './workos.js';
import { zendeskScenario } from './zendesk.js';

/**
 * Alphabetical scenario registry. Add new deep scenarios here and keep the
 * list sorted so the smoke-run report comes out in a stable order and diffs
 * between runs stay reviewable.
 */
export const scenarios: Scenario[] = [
  anthropicScenario,
  clerkScenario,
  confluenceScenario,
  discordScenario,
  elevenlabsScenario,
  exaScenario,
  figmaScenario,
  firefliesScenario,
  githubScenario,
  gitlabScenario,
  googleAnalyticsScenario,
  googleCalendarScenario,
  googleDocsScenario,
  googleDriveScenario,
  googleMailScenario,
  googleSheetScenario,
  hubspotScenario,
  incidentIoScenario,
  jiraScenario,
  linearScenario,
  microsoftExcelScenario,
  microsoftPowerpointScenario,
  microsoftTeamsScenario,
  microsoftWordScenario,
  notionScenario,
  oneDriveScenario,
  openaiScenario,
  outlookScenario,
  posthogScenario,
  resendScenario,
  sendgridScenario,
  sharepointOnlineScenario,
  slackScenario,
  snowflakeScenario,
  stripeScenario,
  supabaseScenario,
  twitterScenario,
  workdayOauthScenario,
  workosScenario,
  zendeskScenario,
];
