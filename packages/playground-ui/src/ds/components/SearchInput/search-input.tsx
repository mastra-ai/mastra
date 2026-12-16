import { useEffect, useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';
import { useDebouncedCallback } from 'use-debounce';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/ds/components/InputGroup';
import type { InputGroupInputProps, InputGroupProps } from '@/ds/components/InputGroup';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { IconMagnifyingGlass } from '@/ds/icons/central/IconMagnifyingGlass';
import { useKeydown } from '@/lib/keyboard';
import { mergeRefs } from '@/lib/merge-refs';

type SearchInputBaseProps = Omit<
  InputGroupInputProps,
  'value' | 'defaultValue' | 'onChange' | 'type' | 'ref' | 'error'
> & {
  /** The field's accessible name. */
  label: string;
  /** Called with the text as it changes; with `debounceMs`, after the pause and right away when cleared. */
  onValueChange: (value: string) => void;
  /** Cmd/Ctrl+Shift+F focuses the field. Give it to the one main search of a page. */
  shortcut?: boolean;
  /** Shows a Close button that clears the text and calls this, e.g. to collapse the search. */
  onClose?: () => void;
  size?: InputGroupProps['size'];
  /** A control at the end of the field that narrows the search, such as a filter menu. Pass an `InputGroupButton`. */
  action?: ReactNode;
  className?: string;
  ref?: Ref<HTMLInputElement>;
};

/**
 * Controlled by `value` (it follows every change the parent makes, e.g. a URL change or a Reset)
 * or keeping its own text from `defaultValue`. Either way `debounceMs` delays `onValueChange`
 * while typing; a controlled field shows what was typed until the parent's value moves.
 */
export type SearchInputProps = SearchInputBaseProps &
  ({ value: string; defaultValue?: never } | { value?: never; defaultValue?: string }) & {
    debounceMs?: number;
  };

/** A list page's search: the toolbar size, typing reported after a pause, and Cmd/Ctrl+Shift+F. */
// eslint-disable-next-line react-refresh/only-export-components -- spread into every list page's search
export const listSearchProps = {
  size: 'sm',
  debounceMs: 300,
  shortcut: true,
} as const satisfies Pick<SearchInputProps, 'size' | 'debounceMs' | 'shortcut'>;

/**
 * Typed text, the parent's value it was typed over, and the search this field had already sent
 * then (the parent may still be applying it, e.g. through the URL).
 */
type Draft = { text: string; over: string; sent?: string };

/** What the field shows: its own text, or the parent's value unless a draft was typed over it. */
function shownText({ value, ownText, draft }: { value?: string; ownText: string; draft?: Draft }) {
  if (value === undefined) return ownText;
  if (draft && (draft.over === value || draft.sent === value)) return draft.text;
  return value;
}

/**
 * A search field: an `InputGroup` with a search icon and a clear button, nothing styled of its
 * own. Compose `InputGroup` directly for anything this doesn't cover.
 */
export function SearchInput({
  label,
  value,
  defaultValue = '',
  onValueChange,
  debounceMs = 0,
  shortcut = false,
  onClose,
  size,
  action,
  className,
  ref,
  ...inputProps
}: SearchInputProps) {
  const [ownText, setOwnText] = useState(defaultValue);
  // Kept after the debounce fires: a router can apply the sent search renders later, and until
  // then the field must keep the typed text instead of flashing back to the old value.
  const [draft, setDraft] = useState<Draft>();
  // The last search this field sent and the parent hasn't applied yet.
  const sentRef = useRef<string>(undefined);
  const report = (next: string) => {
    sentRef.current = next;
    onValueChange(next);
  };
  const debouncedChange = useDebouncedCallback(report, debounceMs);
  const text = shownText({ value, ownText, draft });
  const editable = !inputProps.disabled && !inputProps.readOnly;
  const hasButton = Boolean(onClose || (text && editable));
  const inputRef = useRef<HTMLInputElement>(null);

  useKeydown(
    {
      'mod+shift+f': () => {
        inputRef.current?.focus();
        inputRef.current?.select();
      },
    },
    { enabled: shortcut },
  );

  useEffect(() => () => debouncedChange.cancel(), [debouncedChange]);

  // When the parent's value moves, the draft and any search still waiting on the debounce are stale
  // (a Reset or URL change replaced the text) unless the parent is only applying what this field
  // already sent; then only text typed since is still a draft, now over the applied value.
  useEffect(() => {
    if (value !== undefined && value === sentRef.current) {
      sentRef.current = undefined;
      setDraft(d => (!d || d.text === value ? undefined : { ...d, over: value }));
      return;
    }
    sentRef.current = undefined;
    setDraft(undefined);
    debouncedChange.cancel();
  }, [value, debouncedChange]);

  const change = (next: string) => {
    setOwnText(next);
    if (next && debounceMs > 0) {
      if (value !== undefined) setDraft({ text: next, over: value, sent: sentRef.current });
      debouncedChange(next);
      return;
    }
    setDraft(undefined);
    debouncedChange.cancel();
    report(next);
  };

  return (
    <InputGroup size={size} className={className}>
      <InputGroupAddon>
        <IconMagnifyingGlass />
      </InputGroupAddon>
      <InputGroupInput
        {...inputProps}
        ref={mergeRefs(inputRef, ref)}
        type="search"
        aria-label={label}
        value={text}
        onChange={event => change(event.target.value)}
      />
      {/* Always rendered so the field keeps its width when text appears (it can be sized by its
          content, e.g. joined in a ButtonsGroup). While empty only the button hides, so a click on
          its spot still lands on the addon, which focuses the input. */}
      <InputGroupAddon align="inline-end" aria-hidden={!hasButton}>
        <InputGroupButton
          aria-label={onClose ? 'Close search' : 'Clear search'}
          className={hasButton ? undefined : 'invisible'}
          inert={!hasButton}
          onClick={() => {
            if (editable) change('');
            if (onClose) onClose();
            else inputRef.current?.focus();
          }}
        >
          <IconCrossMedium />
        </InputGroupButton>
      </InputGroupAddon>
      {action ? <InputGroupAddon align="inline-end">{action}</InputGroupAddon> : null}
    </InputGroup>
  );
}
