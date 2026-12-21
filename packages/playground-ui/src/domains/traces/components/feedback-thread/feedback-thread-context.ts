import { createContext, useContext } from 'react';
import type { CommentVariant } from '@/ds/components/Comment';

export type FeedbackThreadContextValue = {
  /** The thread's comment layout, which its list parts draw with. */
  variant: CommentVariant;
};

export const FeedbackThreadContext = createContext<FeedbackThreadContextValue>({ variant: 'thread' });

/** The enclosing `FeedbackThread`'s layout. */
export function useFeedbackThread() {
  return useContext(FeedbackThreadContext);
}
