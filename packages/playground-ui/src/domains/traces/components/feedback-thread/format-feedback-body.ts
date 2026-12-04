import type { FeedbackItem } from '@mastra/client-js';

/** What a feedback row says: its comment or text value, a thumb for a thumbs rating, else the raw value. */
export function formatFeedbackBody(feedback: FeedbackItem): string {
  const text = feedback.comment || (typeof feedback.value === 'string' ? feedback.value : '');
  if (text) return text;
  if (feedback.feedbackType === 'thumbs') return feedback.value === 1 ? '\u{1F44D}' : '\u{1F44E}';
  return String(feedback.value ?? '');
}
