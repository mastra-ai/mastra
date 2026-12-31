import type { ReactNode } from 'react';
import { Button } from '@/ds/components/Button/Button';
import { TrashIcon } from '@/ds/icons/TrashIcon';

/** Trailing row details, revealed on hover or keyboard focus. */
export function RowActions({ children }: { children: ReactNode }) {
  return (
    <span className="ml-auto flex shrink-0 items-center gap-1 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
      {children}
    </span>
  );
}

export function DeleteButton({ name, onClick }: { name: string; onClick: () => void }) {
  return (
    <Button
      variant="destructive-ghost"
      size="icon-sm"
      tooltip={`Delete ${name}`}
      onClick={event => {
        event.stopPropagation();
        onClick();
      }}
      onKeyDown={event => event.stopPropagation()}
    >
      <TrashIcon />
    </Button>
  );
}
