import type { ReactNode } from 'react';

export function AgentThreadContent({
  threadId,
  headerSlot,
  children,
}: {
  threadId: string;
  /** Rendered above the chat, for example thread-level actions. */
  headerSlot?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div key={threadId} className="relative flex h-full min-h-0 flex-col">
      {headerSlot}
      <div className="relative grid min-h-0 flex-1">{children}</div>
    </div>
  );
}
