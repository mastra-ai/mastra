import type { UserMessageAttributes } from '@mastra/react';

/**
 * The browser's IANA time zone as user-message attributes, so a time signal
 * on the agent can show the user's local time. Empty when the browser can't tell.
 */
export function browserTimeZoneAttributes(): { attributes?: UserMessageAttributes } {
  try {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return timeZone ? { attributes: { timeZone } } : {};
  } catch {
    return {};
  }
}
