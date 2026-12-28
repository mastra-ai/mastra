import { useRef, useState } from 'react';
import type { FormEvent, ReactNode, RefObject } from 'react';

import { Button } from '@/ds/components/Button';
import { Input } from '@/ds/components/Input';
import { KeyLabel } from '@/ds/components/Kbd/key-label';
import { Popover, PopoverContent, PopoverTrigger } from '@/ds/components/Popover';
import type { PopoverTriggerProps } from '@/ds/components/Popover';
import { Txt } from '@/ds/components/Txt';
import { focusRing } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

export interface RenamePopoverProps {
  /** The current name, offered selected as the starting text. */
  name: string;
  /** What the field edits, e.g. "Phase name": its accessible name, and the popover's. */
  label: string;
  /**
   * Saves the trimmed name. The popover closes once it resolves; a rejection keeps it open and shows the reason. Not
   * called for a name left as it was.
   */
  onRename: (name: string) => unknown;
  /** Before the field: the control for the icon that goes with the name, e.g. an `IconPicker`. It saves on its own. */
  icon?: ReactNode;
  /** The longest name the store takes, in UTF-16 units. */
  maxLength?: number;
  /** Cuts the typed text to what the store keeps, for a limit `maxLength` can't count. */
  clip?: (text: string) => string;
  /** Controls the popover, to open it from elsewhere, such as a "Rename" menu item. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** What the popover sits against while no `RenamePopoverTrigger` opens it: the row or card being renamed. */
  anchor?: RefObject<Element | null>;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  /** The `RenamePopoverTrigger`, when the name itself opens the popover. */
  children?: ReactNode;
}

/**
 * Renames something where it is shown: a small popover with the name selected, ready to be typed over. Enter or Done
 * saves it; Escape or a click elsewhere drops it. Open it from the name with `RenamePopoverTrigger`, or from a menu
 * with `open` and `anchor`.
 */
export function RenamePopover({
  name,
  label,
  onRename,
  icon,
  maxLength,
  clip,
  open: openProp,
  onOpenChange,
  anchor,
  side = 'bottom',
  align = 'start',
  children,
}: RenamePopoverProps) {
  const [openState, setOpenState] = useState(false);
  const [pending, setPending] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const open = openProp ?? openState;
  const setOpen = (next: boolean) => {
    setOpenState(next);
    onOpenChange?.(next);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next, details) => {
        // Closing now would lose the reason if the save is refused.
        if (pending) return details.cancel();
        setOpen(next);
      }}
    >
      {children}
      <PopoverContent
        anchor={anchor}
        side={side}
        align={align}
        padding="menu"
        aria-label={label}
        className="w-76"
        initialFocus={inputRef}
      >
        <RenameForm
          inputRef={inputRef}
          name={name}
          label={label}
          icon={icon}
          maxLength={maxLength}
          clip={clip}
          pending={pending}
          onPendingChange={setPending}
          onRename={onRename}
          onDone={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
}

/** Mounted with the popover's content, so each opening starts from the current name. */
function RenameForm({
  inputRef,
  name,
  label,
  icon,
  maxLength,
  clip,
  pending,
  onPendingChange,
  onRename,
  onDone,
}: Pick<RenamePopoverProps, 'name' | 'label' | 'icon' | 'maxLength' | 'clip' | 'onRename'> & {
  inputRef: RefObject<HTMLInputElement | null>;
  pending: boolean;
  onPendingChange: (pending: boolean) => void;
  onDone: () => void;
}) {
  const [draft, setDraft] = useState(name);
  const [error, setError] = useState<string>();
  const next = draft.trim();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    // React bubbles events through portals: a form around the trigger must not submit too.
    event.stopPropagation();
    if (!next || pending) return;
    if (next === name) return onDone();
    onPendingChange(true);
    try {
      await onRename(next);
      onDone();
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : `Couldn’t save the ${label.toLowerCase()}`);
    } finally {
      onPendingChange(false);
    }
  };

  return (
    <form className="flex flex-col gap-1" onSubmit={event => void submit(event)}>
      <div className="flex items-center gap-1">
        {icon}
        <Input
          ref={inputRef}
          size="sm"
          aria-label={label}
          aria-invalid={error !== undefined || undefined}
          className="min-w-0 flex-1"
          value={draft}
          maxLength={maxLength}
          readOnly={pending}
          onFocus={event => event.currentTarget.select()}
          onChange={event => {
            const typed = event.currentTarget.value;
            setDraft(clip ? clip(typed) : typed);
            // The reason shown was for the name just refused, not the one being typed now.
            setError(undefined);
          }}
          onKeyDown={event => {
            // Enter that confirms an input-method candidate is not a save.
            if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) {
              event.preventDefault();
            }
          }}
        />
        <Button
          type="submit"
          variant="primary"
          size="sm"
          className="shrink-0"
          disabled={!next}
          loading={pending}
          iconEnd={
            <span aria-hidden>
              <KeyLabel>↵</KeyLabel>
            </span>
          }
        >
          Done
        </Button>
      </div>
      {error ? (
        <Txt as="p" variant="caption" tone="destructive" role="alert" className="px-2 pb-1">
          {error}
        </Txt>
      ) : null}
    </form>
  );
}

export type RenamePopoverTriggerProps = Pick<PopoverTriggerProps, 'children' | 'className'>;

/**
 * The name itself, as the button that opens the popover. It takes the typography of the text around it and shows it can
 * be clicked on hover.
 */
export function RenamePopoverTrigger({ className, children }: RenamePopoverTriggerProps) {
  return (
    <PopoverTrigger
      // The name stays the accessible name, so a heading around it still reads as the name alone.
      aria-description="Rename"
      render={<button type="button" />}
      className={cn(
        // The fill overhangs the text, so the name keeps the edge it has without the button.
        '-mx-1 block max-w-[calc(100%+--spacing(2))] cursor-pointer truncate rounded-md px-1 py-0.5 text-left',
        'hover:bg-fill-hover data-[popup-open]:bg-fill-hover',
        focusRing,
        className,
      )}
    >
      {children}
    </PopoverTrigger>
  );
}
