import { useState } from 'react';
import { FeedbackComposer } from './feedback-composer';
import { Notice } from '@/ds/components/Notice';
import { usePendingAction } from '@/hooks/use-pending-action';

const SUBMIT_FAILED_MESSAGE = 'Could not save feedback. Please try again.';

export type FeedbackThreadComposerProps = {
  /** Saves a comment, trimmed. The composer stays busy until it settles; a rejection keeps the draft and says so. */
  onSubmit: (text: string) => Promise<unknown>;
};

/**
 * The "Leave feedback" field and its draft. Keep it mounted while the list under it changes state, so the
 * draft survives a page that loads or fails.
 */
export function FeedbackThreadComposer({ onSubmit }: FeedbackThreadComposerProps) {
  const [text, setText] = useState('');
  const send = usePendingAction(async (sent: string) => {
    await onSubmit(sent.trim());
    // Text typed while the comment was sending is a new draft: keep it.
    setText(current => (current === sent ? '' : current));
  });
  const sendBlocked = text.trim().length === 0 || send.isRunning;

  return (
    <>
      <FeedbackComposer
        value={text}
        onChange={setText}
        sendBlocked={sendBlocked}
        onSubmit={() => {
          if (!sendBlocked) void send.run(text);
        }}
      />
      {send.failed && (
        <Notice variant="destructive" role="alert">
          <Notice.Message>{SUBMIT_FAILED_MESSAGE}</Notice.Message>
        </Notice>
      )}
    </>
  );
}
