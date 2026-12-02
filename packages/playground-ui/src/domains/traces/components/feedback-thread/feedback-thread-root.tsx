import { useState } from 'react';
import type { ReactNode } from 'react';
import { FeedbackComposer } from './feedback-composer';
import { FeedbackThreadContext } from './feedback-thread-context';
import { Comment } from '@/ds/components/Comment';
import type { CommentVariant } from '@/ds/components/Comment';
import { Notice } from '@/ds/components/Notice';

const SUBMIT_FAILED_MESSAGE = 'Could not save feedback. Please try again.';

export type FeedbackThreadProps = {
  /** Saves a comment, trimmed. The composer stays busy until it settles; a rejection keeps the draft and says so. */
  onSubmit: (text: string) => Promise<unknown>;
  /**
   * Comment layout variant. Defaults to `thread` (avatar gutter + content column);
   * `embed` renders a compact card suitable for inline use.
   */
  variant?: CommentVariant;
  /**
   * The feedback under the composer, picked by the host where it loads it: `FeedbackThread.ListSkeleton`
   * while the page loads, `FeedbackThread.ListError` when it failed, then `FeedbackThread.List`. The
   * composer and its draft stay put whichever of them shows.
   */
  children: ReactNode;
};

/** Feedback as a comment thread: the composer, then the feedback the host puts below it. */
export function FeedbackThreadRoot({ onSubmit, variant = 'thread', children }: FeedbackThreadProps) {
  const [text, setText] = useState('');
  const [isSubmitting, setSubmitting] = useState(false);
  const [submitFailed, setSubmitFailed] = useState(false);
  const sendBlocked = text.trim().length === 0 || isSubmitting;

  const submit = async (sent: string) => {
    setSubmitFailed(false);
    setSubmitting(true);
    try {
      await onSubmit(sent.trim());
      // Text typed while the comment was sending is a new draft: keep it.
      setText(current => (current === sent ? '' : current));
    } catch {
      // Keep the draft so the comment isn't lost.
      setSubmitFailed(true);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <FeedbackThreadContext.Provider value={{ variant }}>
      <Comment variant={variant} className="min-h-0 gap-3">
        <FeedbackComposer
          value={text}
          onChange={setText}
          sendBlocked={sendBlocked}
          onSubmit={() => {
            if (!sendBlocked) void submit(text);
          }}
        />
        {submitFailed && (
          <Notice variant="destructive" role="alert">
            <Notice.Message>{SUBMIT_FAILED_MESSAGE}</Notice.Message>
          </Notice>
        )}
        {children}
      </Comment>
    </FeedbackThreadContext.Provider>
  );
}
