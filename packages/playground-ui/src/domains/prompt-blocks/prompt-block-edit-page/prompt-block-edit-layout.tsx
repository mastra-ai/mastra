import type { ReactNode } from 'react';
import { ScrollArea } from '@/ds/components/ScrollArea';

export interface PromptBlockEditLayoutProps {
  /** The sidebar's sections, top to bottom: `PromptBlockEdit.Details`, `.Variables`, `.UsedBy`, or their skeletons. */
  sidebar: ReactNode;
  /** Pinned under the sidebar: `PromptBlockEdit.SaveActions` or `.CreateAction`. */
  actions?: ReactNode;
  /** Above the content: `PromptBlockEdit.PreviousVersionNotice`. */
  notice?: ReactNode;
  /** `PromptBlockEdit.Content`, or its skeleton. */
  content: ReactNode;
}

/** The prompt block editor's page. It owns no state and fetches nothing: it only places its slots. */
export function PromptBlockEditLayout({ sidebar, actions, notice, content }: PromptBlockEditLayoutProps) {
  return (
    <div className="grid h-full grid-cols-[auto_1fr] overflow-y-auto">
      <div className="flex h-full flex-col overflow-y-auto border-r border-border bg-card">
        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col divide-y divide-border">{sidebar}</div>
        </ScrollArea>
        {actions && <div className="shrink-0 p-4">{actions}</div>}
      </div>
      <div className="flex h-full flex-col overflow-y-auto py-4">
        {notice && <div className="px-4 pb-4">{notice}</div>}
        <div className="min-h-0 flex-1">{content}</div>
      </div>
    </div>
  );
}
