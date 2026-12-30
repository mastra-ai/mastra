import { useRef, useState } from 'react';
import type { FocusEvent, RefObject } from 'react';
import { flushSync } from 'react-dom';

/**
 * Whether a `collapsible` search shows its field or only its button. It is open while focus is in it and
 * stays open while it holds text, whoever set it, so a search that narrows the page is never hidden.
 */
export function useCollapsibleSearch({
  collapsible,
  text,
  inputRef,
}: {
  collapsible: boolean;
  text: string;
  inputRef: RefObject<HTMLInputElement | null>;
}) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const collapsed = collapsible && !open && !text;

  return {
    collapsed,
    buttonRef,
    // Both flush first: focus can only move to a part once it is no longer inert.
    expand: () => {
      flushSync(() => setOpen(true));
      inputRef.current?.focus();
    },
    collapse: () => {
      flushSync(() => setOpen(false));
      buttonRef.current?.focus();
    },
    onFocus: (event: FocusEvent) => {
      if (event.target !== buttonRef.current) setOpen(true);
    },
    onBlur: (event: FocusEvent) => {
      // Switching tabs or windows blurs the field too, but it stays the active element and gets focus back.
      const keepsFocus = event.target === document.activeElement;
      if (!keepsFocus && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
    },
  };
}
