import { useChatRuntime } from '../../context/useChatRuntime';

/** Count of queued follow-up messages, shown only when work is pending. */
export function QueuedFollowUps() {
  const { followUpCount } = useChatRuntime();

  if ((followUpCount ?? 0) <= 0) return null;

  return <span>{followUpCount} queued</span>;
}
