import type { ReactNode } from 'react';
import { Txt } from '@/ds/components/Txt';

export interface DocumentEditorHeaderProps {
  /** Text, or `DocumentEditor.TitleInput` to edit the name in place. */
  title: ReactNode;
  /** Text, or `DocumentEditor.DescriptionInput` to edit it in place. */
  description?: ReactNode;
  badge?: ReactNode;
}

export function DocumentEditorHeader({ title, description, badge }: DocumentEditorHeaderProps) {
  return (
    // The gap keeps the outlines of an editable title and description from overlapping.
    <div className="flex flex-col gap-1.5">
      <span className="flex min-w-0 items-center gap-2">
        {/* `display` sits above the body's `#` heading (`title`), so the document's name outranks its own sections. */}
        <Txt as="h2" variant="display" tone="ink" className="min-w-0 flex-1">
          {title}
        </Txt>
        {badge}
      </span>
      {description ? (
        <Txt variant="body" tone="muted">
          {description}
        </Txt>
      ) : null}
    </div>
  );
}
