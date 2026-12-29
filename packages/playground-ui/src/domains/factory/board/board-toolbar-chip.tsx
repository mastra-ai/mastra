import type { ReactNode } from 'react';

import { Button } from '@/ds/components/Button';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { Icon } from '@/ds/icons/Icon';

/** One thing narrowing or ordering the board: the chip opens its choices (`children`), its × takes it off. */
export function BoardToolbarChip({
  label,
  description,
  icon,
  content,
  onRemove,
  onMenuOpen,
  onMenuClosed,
  children,
}: {
  /** What the chip sets, e.g. "Label". */
  label: string;
  /** What it is set to, in words, e.g. "bug and voice". */
  description: string;
  icon?: ReactNode;
  content: ReactNode;
  onRemove: () => void;
  onMenuOpen: () => void;
  onMenuClosed: () => void;
  /** The menu's content. */
  children: ReactNode;
}) {
  return (
    <div
      role="group"
      aria-label={`${label}: ${description}`}
      className="flex max-w-full min-w-0 items-center rounded-full bg-fill-hover"
    >
      <DropdownMenu onOpenChange={open => open && onMenuOpen()} onOpenChangeComplete={open => !open && onMenuClosed()}>
        <DropdownMenu.Trigger
          variant="ghost"
          size="sm"
          aria-label={`Change ${label}: ${description}`}
          className="min-w-0 shrink"
        >
          {/* The slot gives the icon a Button icon's size and inset. */}
          {icon && (
            <Icon data-slot="button-icon" size="sm" className="shrink-0">
              {icon}
            </Icon>
          )}
          <span className="flex min-w-0 items-center gap-1.5 truncate text-foreground">{content}</span>
        </DropdownMenu.Trigger>
        {children}
      </DropdownMenu>
      {/* Over the end of the label's own inset, so the × sits as close to the text as the icon does. */}
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={`Remove ${label}: ${description}`}
        className="-ml-2 shrink-0"
        onClick={onRemove}
      >
        <IconCrossMedium />
      </Button>
    </div>
  );
}
