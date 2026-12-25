import { Notice } from '@/ds/components/Notice';

export type FeedbackThreadListErrorProps = {
  /** Asks for the page again (e.g. the feedback query's `refetch`); offers "Try again" when given. */
  onRetry?: () => void;
};

/** Under the composer when the page of feedback failed to load. */
export function FeedbackThreadListError({ onRetry }: FeedbackThreadListErrorProps) {
  return (
    <Notice
      variant="destructive"
      role="alert"
      action={onRetry && <Notice.Button onClick={onRetry}>Try again</Notice.Button>}
    >
      <Notice.Message>Could not load feedback.</Notice.Message>
    </Notice>
  );
}
