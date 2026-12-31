import type { ReactNode } from 'react';

export interface DocumentEditorMainProps {
  footer?: ReactNode;
  children: ReactNode;
}

export function DocumentEditorMain({ footer, children }: DocumentEditorMainProps) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-3">
      {/* The gutter scrolls with the text, so a field's outline in the header isn't clipped at the column's edge. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-8 pt-4">
        <div className="mx-auto flex w-full max-w-170 flex-col gap-6">{children}</div>
      </div>
      {footer ? (
        <div className="px-8">
          <div className="mx-auto w-full max-w-170">{footer}</div>
        </div>
      ) : null}
    </div>
  );
}
