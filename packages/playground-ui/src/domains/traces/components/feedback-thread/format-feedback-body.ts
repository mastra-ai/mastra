import type { FeedbackItem } from '@mastra/client-js';

/** A thumb for a numeric thumbs rating, else the raw value. */
function formatFeedbackValue({ feedbackType, value }: FeedbackItem): string {
  if (feedbackType === 'thumbs' && typeof value === 'number') return value === 1 ? '\u{1F44D}' : '\u{1F44E}';
  return String(value ?? '');
}

/** What a feedback row says: its value, then the comment that explains it. */
export function formatFeedbackBody(feedback: FeedbackItem): string {
  return [...new Set([formatFeedbackValue(feedback), feedback.comment])].filter(Boolean).join(' · ');
}
