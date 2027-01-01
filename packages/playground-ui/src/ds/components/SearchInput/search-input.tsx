import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode, Ref } from 'react';
import { useDebouncedCallback } from 'use-debounce';
import { useCollapsibleSearch } from './use-collapsible-search';
import { Button } from '@/ds/components/Button';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/ds/components/InputGroup';
import type { InputGroupInputProps, InputGroupProps } from '@/ds/components/InputGroup';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { IconMagnifyingGlass } from '@/ds/icons/central/IconMagnifyingGlass';
import { useKeydown } from '@/lib/keyboard';
import { mergeRefs } from '@/lib/merge-refs';
import { cn } from '@/lib/utils';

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
  /**
   * Rests as a ghost icon button that opens into the field on click, for a search that is secondary on its page.
   * The field closes when it loses focus, or on Escape, once it is empty; Escape clears it first. It fills its
   * container unless `className` gives it a width, so reserve that room to keep its neighbours still.
   */
  collapsible?: boolean;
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

const COLLAPSED_WIDTH = { sm: 'w-control-sm', md: 'w-control-md', lg: 'w-control-lg' };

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
  collapsible = false,
  size = 'md',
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
  const inputRef = useRef<HTMLInputElement>(null);
  const { collapsed, buttonRef, expand, collapse, onFocus, onBlur } = useCollapsibleSearch({
    collapsible,
    text,
    inputRef,
  });
  const hasButton = !collapsed && Boolean(onClose || (text && editable));

  useKeydown(
    {
      'mod+shift+f': () => {
        if (collapsed) expand();
        else inputRef.current?.focus();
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

  const clearOrCollapseOnEscape = (event: KeyboardEvent<HTMLInputElement>) => {
    inputProps.onKeyDown?.(event);
    if (!collapsible || event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    if (!text) collapse();
    else if (editable) change('');
  };

  return (
    <InputGroup
      size={size}
      className={cn(
        // Clipped, not `overflow-hidden`: focusing the input would scroll a hidden box mid-transition.
        collapsible &&
          'flex-none overflow-clip transition-[width,background-color,box-shadow] duration-slow ease-out-custom motion-reduce:transition-none',
        className,
        collapsed && [COLLAPSED_WIDTH[size], 'bg-transparent shadow-none'],
      )}
      onFocus={collapsible ? onFocus : undefined}
      onBlur={collapsible ? onBlur : undefined}
    >
      {collapsible ? (
        // The button's glyph is also the field's, so it never moves from the start edge.
        <InputGroupAddon variant="flush" className="pr-0" aria-hidden={!collapsed}>
          <Button
            ref={buttonRef}
            type="button"
            variant="ghost"
            size={`icon-${size}`}
            aria-label={label}
            tooltip={label}
            aria-expanded={!collapsed}
            inert={!collapsed}
            disabled={inputProps.disabled}
            onClick={expand}
          >
            <IconMagnifyingGlass />
          </Button>
        </InputGroupAddon>
      ) : (
        <InputGroupAddon>
          <IconMagnifyingGlass />
        </InputGroupAddon>
      )}
      <InputGroupInput
        {...inputProps}
        {...(collapsible && {
          'aria-hidden': collapsed,
          inert: collapsed,
          className: cn(
            'transition-opacity duration-slow ease-out-custom motion-reduce:transition-none',
            collapsed && 'opacity-0',
          ),
          onKeyDown: clearOrCollapseOnEscape,
        })}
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
      {action ? (
        <InputGroupAddon align="inline-end" inert={collapsed}>
          {action}
        </InputGroupAddon>
      ) : null}
    </InputGroup>
  );
}
