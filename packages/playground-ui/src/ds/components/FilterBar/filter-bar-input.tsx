import type { BaseUIEvent } from '@base-ui/react/types';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { flushSync } from 'react-dom';
import { FILTER_BAR_CONTROL_SIZE, FilterBarFieldLabel, alwaysHighlightProps } from './filter-bar-chip';
import { useFilterBarContext } from './filter-bar-context';
import { FilterBarOptionLabel, FilterBarOptionList } from './filter-bar-option-list';
import { findGroup } from './filter-bar-tree';
import { matchesQueryFilter } from './match-query';
import type {
  FilterBarDraft,
  FilterBarField,
  FilterBarOperator,
  FilterBarOption,
  FilterBarScope,
  FilterBarValue,
} from './types';
import { parseFieldValue } from './types';
import { useValueStep } from './use-value-step';
import { Button } from '@/ds/components/Button/Button';
import { ComboboxPrimitive, comboboxStyles } from '@/ds/components/Combobox';
import { comboboxTriggerClass } from '@/ds/components/Combobox/combobox-styles';
import { Kbd } from '@/ds/components/Kbd/kbd';
import { Txt } from '@/ds/components/Txt';
import { IconChainLink3 } from '@/ds/icons/central/IconChainLink3';
import { IconCodeBrackets } from '@/ds/icons/central/IconCodeBrackets';
import { IconFilter2 } from '@/ds/icons/central/IconFilter2';
import { FLOATING_POSITION_METHOD } from '@/ds/primitives/floating';
import { inputFocusBorderWithin, unstyledFormElementStyle } from '@/ds/primitives/form-element';
import { MENU_SIDE_OFFSET } from '@/ds/primitives/menu-item';
import { passwordManagerOptOutProps } from '@/ds/primitives/password-manager-autofill';
import { usePortalContainer } from '@/ds/primitives/portal-container';
import { useIsApplePlatform } from '@/hooks/use-keyboard-shortcut-label';
import { cn } from '@/lib/utils';

type Step = 'field' | 'operator' | 'value';

type Item = FilterBarField | FilterBarOperator | FilterBarOption;

const getItemLabel = (item: Item) => ('label' in item && item.label ? item.label : 'value' in item ? item.value : '');

const EMPTY_ITEMS: readonly Item[] = [];
/** Pinned last entry of the field list that spawns an advanced filter (an `or` group) instead of a filter. */
const ADVANCED_FIELD_ID = '__filter-bar-advanced__';
const ADVANCED_FIELD: FilterBarField = {
  id: ADVANCED_FIELD_ID,
  label: 'Advanced filter…',
  icon: IconCodeBrackets,
  operators: [],
};

/** Field-list entries that each start a related clause on one scope ("Has spans…"). */
const SCOPE_FIELD_PREFIX = '__filter-bar-scope__:';
const scopeFields = new WeakMap<FilterBarScope, FilterBarField>();
const scopeFieldOf = (scope: FilterBarScope): FilterBarField => {
  let field = scopeFields.get(scope);
  if (!field) {
    const quantifier = scope.quantifiers[0];
    field = {
      id: `${SCOPE_FIELD_PREFIX}${scope.id}`,
      label: `${quantifier ? `${quantifier.label} ` : ''}${scope.label}…`,
      icon: IconChainLink3,
      operators: [],
    };
    scopeFields.set(scope, field);
  }
  return field;
};

export type FilterBarInputProps = {
  placeholder?: string;
  className?: string;
  'aria-label'?: string;
  /**
   * Group this instance commits into; omit for the bar's own input. Only the instance whose
   * `groupId` matches the provider's `inputTarget` renders, so a single input is ever mounted.
   */
  groupId?: string;
  /** Called when Escape is pressed on an empty query inside a group, after the input hands back to the bar. */
  onLeave?: () => void;
  /**
   * Closes the list once a condition is committed instead of reopening it on the fields, for bars
   * that mostly take one condition. Focus stays in the input; typing or ArrowDown reopens it.
   */
  closeOnCommit?: boolean;
};

/**
 * Typeahead entry point: type to pick a field, then an operator, then a value.
 * Focus never leaves the input; the popup is driven with the arrow keys.
 */
export function FilterBarInput(props: FilterBarInputProps) {
  const ctx = useFilterBarContext();
  if (ctx.inputTarget !== props.groupId) return null;
  return <FilterBarInputImpl {...props} />;
}

function FilterBarInputImpl({
  placeholder = 'Filter',
  className,
  'aria-label': ariaLabel = 'Add filter',
  groupId,
  onLeave,
  closeOnCommit = false,
}: FilterBarInputProps) {
  const ctx = useFilterBarContext();
  const container = usePortalContainer();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlighted, setHighlighted] = useState<Item | null>(null);
  const [emptyForStepChange, setEmptyForStepChange] = useState(false);
  const modEnterLabel = useIsApplePlatform() ? '⌘↵' : 'Ctrl ↵';

  // The draft lives in the provider so the chip list can render it; the step follows from it.
  const { draft, setDraft: setDraftState, commitDraft } = ctx;
  const step: Step = !draft ? 'field' : !draft.operatorId ? 'operator' : 'value';
  const field = draft ? ctx.getField(draft.fieldId, groupId) : undefined;
  // A new condition sits in the target group; the operators it may take depend on that place.
  const place = useMemo(() => ctx.placeOf(groupId), [ctx, groupId]);
  const fieldOperators = useMemo(() => (field ? ctx.getFieldOperators(field, place) : []), [ctx, field, place]);
  const operator = draft?.operatorId
    ? (fieldOperators.find(o => o.id === draft.operatorId) ?? ctx.getOperator(draft.operatorId))
    : undefined;
  // The advanced option lives in the bar only; inside a popover, nesting is the editor's `+ Group`.
  const offerAdvanced = ctx.groupsEnabled && groupId === undefined;
  // Related clauses start from the bar too; inside a popover they come from the editor's `Related`.
  const scopeOptions = useMemo(
    () => (offerAdvanced && !ctx.scopedGroupsFull ? ctx.scopes.map(scopeFieldOf) : []),
    [offerAdvanced, ctx.scopedGroupsFull, ctx.scopes],
  );
  // Typed text naming no listed field can still be one under the bar's custom-field prefix.
  const customOption = step === 'field' ? ctx.customFieldAt(groupId, query) : undefined;
  const visibleFields = useMemo(() => {
    const offered = (f: FilterBarField) =>
      !f.hidden && (!f.rootOnly || groupId === undefined) && ctx.getFieldOperators(f, place).length > 0;
    const fields = [...ctx.fieldsAt(groupId), ...(customOption ? [customOption] : [])].filter(offered);
    return [...fields, ...scopeOptions, ...(offerAdvanced ? [ADVANCED_FIELD] : [])];
  }, [ctx, offerAdvanced, groupId, customOption, place, scopeOptions]);
  const targetGroup = groupId ? findGroup(ctx.expression, groupId) : undefined;

  // A group's input mounts on demand (see `openGroupInput`) and takes focus itself.
  useEffect(() => {
    if (groupId) inputRef.current?.focus();
  }, [groupId]);

  // Base UI owns the highlight index and keeps it when the list content changes, so a row
  // reached with ArrowDown would carry over into the step that follows. An empty list committed
  // first drops that index, and `autoHighlight` re-anchors on the first row of the new step.
  const withHighlightReset = useCallback((change: () => void) => {
    flushSync(() => setEmptyForStepChange(true));
    change();
    setEmptyForStepChange(false);
  }, []);

  const setDraft = useCallback(
    (next: Omit<FilterBarDraft, 'id' | 'from'> | null) => withHighlightReset(() => setDraftState(next)),
    [withHighlightReset, setDraftState],
  );

  const reset = useCallback(() => {
    setDraftState(null);
    setQuery('');
  }, [setDraftState]);

  const close = useCallback(() => {
    setOpen(false);
    reset();
  }, [reset]);

  const commit = useCallback(
    (fieldId: string, operatorId: string, value: FilterBarValue) => {
      withHighlightReset(() => commitDraft({ fieldId, operatorId }, value));
      setQuery('');
      inputRef.current?.focus();
      // After the focus: focusing the input opens the list.
      if (closeOnCommit) setOpen(false);
    },
    [withHighlightReset, commitDraft, closeOnCommit],
  );

  const selectOperator = useCallback(
    (fieldId: string, next: FilterBarOperator) => {
      if (next.arity === 'none') {
        commit(fieldId, next.id, '');
        return;
      }
      setDraft({ fieldId, operatorId: next.id });
      setQuery('');
    },
    [commit, setDraft],
  );

  const selectField = useCallback(
    (next: FilterBarField) => {
      if (next.id === ADVANCED_FIELD_ID) {
        // `or` is the useful default: an `and` group is indistinguishable from the root.
        const id = ctx.addGroup(undefined, 'or');
        ctx.setOpenGroup(id);
        ctx.openGroupInput(id);
        setQuery('');
        setOpen(false);
        return;
      }
      if (next.id.startsWith(SCOPE_FIELD_PREFIX)) {
        const scope = ctx.getScope(next.id.slice(SCOPE_FIELD_PREFIX.length));
        const quantifier = scope?.quantifiers[0];
        if (!scope || !quantifier) return;
        const id = ctx.addGroup(undefined, 'and', { id: scope.id, quantifierId: quantifier.id });
        ctx.setOpenGroup(id);
        ctx.openGroupInput(id);
        setQuery('');
        setOpen(false);
        return;
      }
      const [only, ...rest] = ctx.getFieldOperators(next, place);
      // Free-text entry with text already typed: that text is the value, so neither the
      // operator nor the value step has anything left to ask.
      if (next.search && only && query.trim() !== '') {
        commit(next.id, only.id, parseFieldValue(next.type, query));
        return;
      }
      // A single allowed operator is implied: skip straight to the value step.
      if (only && rest.length === 0) {
        selectOperator(next.id, only);
        return;
      }
      setDraft({ fieldId: next.id });
      setQuery('');
    },
    [ctx, commit, query, selectOperator, setDraft, place],
  );

  const valueStep = useValueStep({
    field,
    operator,
    query,
    enabled: open && step === 'value',
    setQuery,
    onCommit: value => {
      if (draft?.operatorId) commit(draft.fieldId, draft.operatorId, value);
    },
  });

  // Leaving a group's input hands the target back to the bar; empty groups are pruned when the
  // popover closes, never here.
  const leaveGroup = useCallback(() => {
    if (!groupId) return false;
    ctx.openGroupInput(undefined);
    onLeave?.();
    return true;
  }, [ctx, groupId, onLeave]);

  const stepBack = useCallback(() => {
    if (step === 'value' && draft) {
      // Back to the field step when the operator was implied (single operator).
      const skipOperator = field ? fieldOperators.length === 1 : false;
      setDraft(skipOperator ? null : { fieldId: draft.fieldId });
    } else if (step === 'operator') setDraft(null);
    else if (!leaveGroup()) setOpen(false);
    setQuery('');
  }, [step, draft, field, fieldOperators, setDraft, leaveGroup]);

  // Selection is routed per step and never kept by Base UI (`value` stays null).
  const handleSelect = (item: Item) => {
    if (step === 'field') selectField(item as FilterBarField);
    else if (step === 'operator' && draft) selectOperator(draft.fieldId, item as FilterBarOperator);
    else valueStep.handleSelect(item as FilterBarOption);
  };

  // App-level keys run before Base UI's own input handling.
  const handleKeyDown = (event: BaseUIEvent<KeyboardEvent<HTMLInputElement>>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      // Consumed here: an enclosing popover (advanced filter) must not close on it.
      event.stopPropagation();
      event.preventBaseUIHandler();
      stepBack();
      return;
    }
    if (!open && (event.key === 'ArrowDown' || event.key === 'Enter')) {
      event.preventDefault();
      event.preventBaseUIHandler();
      setOpen(true);
      return;
    }
    if (query === '') {
      if (event.key === 'Backspace') {
        event.preventDefault();
        event.preventBaseUIHandler();
        if (step !== 'field') stepBack();
        else if (targetGroup) {
          // Inside a group: eat its last chip, or drop the group once it is empty.
          const last = targetGroup.nodes.findLast(node => !ctx.leaving.has(node.id));
          if (last) ctx.removeItem(last.id);
          else leaveGroup();
        } else {
          // Chips still animating out are already gone from the value: skip them.
          const last = ctx.items.findLast(item => !ctx.leaving.has(item.id));
          if (last) ctx.removeItem(last.id);
        }
        return;
      }
      if (event.key === 'ArrowLeft' && step === 'field') {
        if (ctx.focusChip(ctx.items.length - 1, -1, 'remove')) event.preventDefault();
        return;
      }
    }
    if (!open) return;

    if (event.key === 'Tab' && highlighted && step !== 'value' && (step === 'operator' || query !== '')) {
      event.preventDefault();
      event.preventBaseUIHandler();
      handleSelect(highlighted);
      return;
    }
    if (step === 'value') {
      const highlightedOption = valueStep.hasSuggestions ? (highlighted as FilterBarOption | null) : null;
      const handled = valueStep.handleKeyDown(event, highlightedOption);
      // Base UI closes on Enter when nothing is highlighted (form submission); the draft must stay open.
      if (handled || (event.key === 'Enter' && highlightedOption === null)) event.preventBaseUIHandler();
    }
  };

  const optionsForStep: Record<Step, readonly Item[]> = {
    field: visibleFields,
    operator: fieldOperators,
    value: valueStep.options,
  };
  const items: readonly Item[] = emptyForStepChange ? EMPTY_ITEMS : optionsForStep[step];

  // A search field is the way out for text that names no field, so it survives the field
  // step's own filtering whatever was typed; every other item matches on its label.
  const filterItem = useCallback(
    (item: Item, text: string, itemToString?: (item: Item) => string) =>
      item === customOption ||
      ('search' in item && item.search === true) ||
      matchesQueryFilter(item, text, itemToString),
    [customOption],
  );

  const inputPlaceholder =
    step === 'field'
      ? placeholder
      : step === 'operator'
        ? 'Operator'
        : valueStep.hasSuggestions && valueStep.allowFreeText
          ? 'Search or type a value'
          : field?.type === 'number'
            ? 'Number'
            : 'Value';

  return (
    <>
      <ComboboxPrimitive.Root<Item>
        items={items}
        itemToStringLabel={getItemLabel}
        // The value step is already filtered (locally or server-side) by useValueSuggestions.
        filter={step === 'value' ? null : filterItem}
        value={null}
        onValueChange={(item, details) => {
          // Never let Base UI keep the selection, fill the input or close: each step routes it.
          details.cancel();
          if (item) handleSelect(item);
        }}
        inputValue={query}
        onInputValueChange={(next, details) => {
          if (details.reason !== 'input-change') return;
          setQuery(next);
          if (!open) setOpen(true);
        }}
        onItemHighlighted={item => setHighlighted(item ?? null)}
        open={open}
        onOpenChange={(next, details) => {
          // Escape is handled by the input (it steps back rather than closing).
          if (!next && details.reason === 'escape-key') return;
          // The input is the anchor, not a trigger: clicking it must keep the draft open.
          if (
            !next &&
            details.reason === 'outside-press' &&
            details.event.target instanceof Node &&
            inputRef.current?.contains(details.event.target)
          ) {
            return;
          }
          if (next) setOpen(true);
          else close();
        }}
        {...alwaysHighlightProps}
        modal={false}
      >
        <div
          ref={anchorRef}
          data-slot="filter-bar-input-trigger"
          className={cn(
            // Same trigger recipe as every other DS Combobox (fill, radius, `[&>svg]` icon sizing
            // and the Button icon offset); the bar itself has no chrome. Focus lives on the
            // nested input, so the recipe's `focus-visible` border becomes `focus-within`.
            comboboxTriggerClass({ variant: 'default', size: FILTER_BAR_CONTROL_SIZE }),
            'w-auto cursor-text',
            groupId === undefined && 'max-w-80 grow basis-32',
            'focus-within:bg-fill-hover',
            inputFocusBorderWithin,
            step === 'field' ? 'min-w-32' : 'min-w-24',
            className,
          )}
        >
          <IconFilter2 aria-hidden className="shrink-0" />
          <ComboboxPrimitive.Input
            ref={el => {
              inputRef.current = el;
              ctx.registerInput(el);
            }}
            aria-label={ariaLabel}
            spellCheck={false}
            {...passwordManagerOptOutProps}
            data-slot="filter-bar-input"
            data-step={step}
            data-target={targetGroup?.id}
            inputMode={step === 'value' && field?.type === 'number' ? 'decimal' : undefined}
            placeholder={inputPlaceholder}
            className={cn(
              unstyledFormElementStyle,
              'min-w-0 flex-1 bg-transparent zoom-safe-text',
              'placeholder:text-muted-foreground placeholder:transition-opacity placeholder:duration-normal focus:placeholder:opacity-70',
            )}
            onFocus={() => setOpen(true)}
            onKeyDown={handleKeyDown}
          />
        </div>
        <ComboboxPrimitive.Portal container={container}>
          <ComboboxPrimitive.Positioner
            // Base UI anchors to the input, which starts after the filter icon; align with the pill instead.
            anchor={anchorRef}
            align="start"
            sideOffset={MENU_SIDE_OFFSET}
            positionMethod={FLOATING_POSITION_METHOD}
            className={comboboxStyles.positioner}
          >
            <ComboboxPrimitive.Popup // Match the pill, with the DS Combobox's 11rem floor (replaces the menu's anchor-width minimum).
              className={cn(comboboxStyles.popup, 'w-(--anchor-width) min-w-44')}
              data-slot="filter-bar-editor"
            >
              {step === 'field' && (
                <FilterBarOptionList<FilterBarField>
                  aria-label="Fields"
                  getKey={f => f.id}
                  renderOption={f => (
                    <>
                      <FilterBarFieldLabel field={f} />
                      {f === customOption && (
                        <span className="min-w-0 truncate text-muted-foreground">Custom field</span>
                      )}
                      {f.search && query !== '' && (
                        <span className="min-w-0 truncate text-muted-foreground">
                          {ctx.getFieldOperators(f, place)[0]?.label} "{query}"
                        </span>
                      )}
                    </>
                  )}
                  emptyText="No matching field."
                />
              )}
              {step === 'operator' && (
                <FilterBarOptionList<FilterBarOperator>
                  aria-label="Operators"
                  getKey={o => o.id}
                  renderOption={o => o.label}
                  emptyText="No matching operator."
                />
              )}
              {step === 'value' && valueStep.hasOptions && (
                <FilterBarOptionList<FilterBarOption>
                  aria-label="Values"
                  aria-multiselectable={valueStep.isMany || undefined}
                  getKey={o => o.value}
                  renderOption={option => <FilterBarOptionLabel option={option} />}
                  isSelected={o => valueStep.isMany && valueStep.selected.includes(o.value)}
                  isLoading={valueStep.isLoading}
                  error={valueStep.error}
                  emptyText={
                    valueStep.allowFreeText ? 'No suggestions. Press Enter to use your text.' : 'No matching value.'
                  }
                />
              )}
              {step === 'value' && !valueStep.hasSuggestions && (
                <div className="flex items-center justify-between gap-2 py-1 pr-1 pl-[.9em]">
                  <Txt variant="caption" tone="muted">
                    {valueStep.validationMessage ?? 'Type a value'}
                  </Txt>
                  <Button
                    size="sm"
                    variant="default"
                    disabled={!valueStep.canCommitQuery}
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => valueStep.submitFreeText()}
                  >
                    Apply
                    <Kbd size="xs">↵</Kbd>
                  </Button>
                </div>
              )}
              {step === 'value' && valueStep.isMany && (
                <div className="flex items-center justify-end gap-1 border-t border-border p-1">
                  <Button
                    size="sm"
                    variant="default"
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => valueStep.commitDone()}
                  >
                    Done
                    <Kbd size="xs">{modEnterLabel}</Kbd>
                  </Button>
                </div>
              )}
            </ComboboxPrimitive.Popup>
          </ComboboxPrimitive.Positioner>
        </ComboboxPrimitive.Portal>
      </ComboboxPrimitive.Root>
    </>
  );
}
