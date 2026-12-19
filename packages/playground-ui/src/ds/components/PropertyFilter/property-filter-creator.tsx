import { forwardRef, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ButtonHTMLAttributes } from 'react';
import { PickMultiPanel } from './pick-multi-panel';
import type { PropertyFilterField, PropertyFilterToken } from './types';
import { Button } from '@/ds/components/Button/Button';
import type { ButtonProps } from '@/ds/components/Button/Button';
import { Combobox } from '@/ds/components/Combobox/combobox';
import { Field, FieldError } from '@/ds/components/Field';
import { Popover, PopoverContent, PopoverTrigger } from '@/ds/components/Popover/popover';
import { Txt } from '@/ds/components/Txt';
import { IconArrowLeft } from '@/ds/icons/central/IconArrowLeft';
import { IconChevronRightMedium } from '@/ds/icons/central/IconChevronRightMedium';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { IconFilter1 } from '@/ds/icons/central/IconFilter1';
import { IconFilter2 } from '@/ds/icons/central/IconFilter2';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import {
  MENU_SIDE_OFFSET,
  menuEmptyClass,
  menuItemButtonClass,
  menuItemTrailingIconClass,
} from '@/ds/primitives/menu-item';
import { MenuScrollArea } from '@/ds/primitives/menu-scroll-area';
import { controlStateColorTransition } from '@/ds/primitives/transitions';
import { quietTextHover } from '@/ds/primitives/typography';
import { cn } from '@/lib/utils';

// Plain <button>s navigated with roving focus (not Base UI).
const FilterMenuButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement>>((props, ref) => (
  <button type="button" role="menuitem" data-filter-item="" ref={ref} {...props} />
));
FilterMenuButton.displayName = 'FilterMenuButton';

export type PropertyFilterCreatorProps = {
  fields: PropertyFilterField[];
  tokens: PropertyFilterToken[];
  onTokensChange: (tokens: PropertyFilterToken[]) => void;
  label?: string;
  disabled?: boolean;
  /** Size passed through to the trigger Button. Defaults to 'md'. */
  size?: ButtonProps['size'];
  /**
   * Called when the user picks a text (id-style) field. Consumers are expected
   * to render a pending applied-filter pill with an active input so the user
   * can type the value inline instead of in this popover.
   */
  onStartTextFilter?: (fieldId: string) => void;
  /**
   * Field ids hidden from the Add Filter dropdown. Use to prevent users from
   * recreating a filter that an upstream context already owns (e.g. the agent
   * id when viewing the agent-scoped traces tab).
   */
  hiddenFieldIds?: readonly string[];
};

/**
 * Minimal Linear-style filter creator: a `+ Filter` button whose popover walks
 * the user through property → value → commit. For id-style text fields, the
 * picker closes immediately and the applied-filter pill owns the input. For
 * `pick-multi` fields (e.g. Root Entity Name) hovering the item opens a
 * separate side popover with checkboxes — each check adds its own applied
 * filter and the main popover stays open so users can pick many.
 */
export function PropertyFilterCreator({
  fields,
  tokens,
  onTokensChange,
  label = 'Add filter',
  disabled,
  size,
  onStartTextFilter,
  hiddenFieldIds,
}: PropertyFilterCreatorProps) {
  const visibleFields = useMemo(() => {
    if (!hiddenFieldIds || hiddenFieldIds.length === 0) return fields;
    const hidden = new Set(hiddenFieldIds);
    return fields.filter(f => !hidden.has(f.id));
  }, [fields, hiddenFieldIds]);
  const [open, setOpen] = useState(false);
  const [fieldId, setFieldId] = useState<string | undefined>();
  const [multiValue, setMultiValue] = useState<string[]>([]);
  const [error, setError] = useState<string | undefined>();
  // Single source of truth for which pick-multi side panel is open. Opens only
  // via explicit click/keyboard press on the menu item — no hover/focus
  // auto-open (was too flicker-prone).
  const [openPickMultiFieldId, setOpenPickMultiFieldId] = useState<string | undefined>();

  // When the user picks a text field we close this popover and hand off focus
  // to the newly-created pill's input — prevent Radix from returning focus to
  // the trigger button in that case.
  const skipCloseFocusRef = useRef(false);

  const togglePickMulti = useCallback((id: string) => {
    setOpenPickMultiFieldId(current => (current === id ? undefined : id));
  }, []);
  const closePickMulti = useCallback(() => setOpenPickMultiFieldId(undefined), []);

  useEffect(() => {
    if (!open) setOpenPickMultiFieldId(undefined);
  }, [open]);

  const selectedField = useMemo(() => visibleFields.find(f => f.id === fieldId), [visibleFields, fieldId]);
  // Only single-use kinds (text, multi-select) count as "used". `pick-multi`
  // allows multiple tokens with the same fieldId.
  const singleUseFieldIds = useMemo(() => {
    const ids = new Set<string>();
    for (const token of tokens) {
      const field = fields.find(f => f.id === token.fieldId);
      if (field && field.kind !== 'pick-multi') ids.add(token.fieldId);
    }
    return ids;
  }, [tokens, fields]);

  const reset = useCallback(() => {
    setFieldId(undefined);
    setMultiValue([]);
    setError(undefined);
  }, []);

  useEffect(() => {
    if (!open) reset();
  }, [open, reset]);

  /**
   * Replace whatever token exists for `fieldId` with the given value. Used by
   * both single-select (radio) and multi-select (checkbox) pick-multi panels.
   * An empty list means nothing is selected, which removes the token here —
   * unlike the applied pill, where the filter stays on in a neutral state.
   */
  const replacePickMultiToken = useCallback(
    (fieldId: string, value: string | string[]) => {
      const existingIndex = tokens.findIndex(t => t.fieldId === fieldId);

      if (Array.isArray(value) && value.length === 0) {
        if (existingIndex === -1) return;
        onTokensChange(tokens.filter((_, i) => i !== existingIndex));
        return;
      }

      if (existingIndex === -1) {
        onTokensChange([...tokens, { fieldId, value }]);
        return;
      }

      const nextTokens = [...tokens];
      nextTokens[existingIndex] = { fieldId, value };
      onTokensChange(nextTokens);
    },
    [onTokensChange, tokens],
  );

  const commit = useCallback(() => {
    if (!selectedField) {
      setError('Choose a property first.');
      return;
    }
    if (singleUseFieldIds.has(selectedField.id)) {
      setError(`Remove the existing ${selectedField.label} filter before adding another.`);
      return;
    }
    if (multiValue.length === 0) {
      setError(`Choose at least one ${selectedField.label.toLowerCase()} value.`);
      return;
    }
    onTokensChange([...tokens, { fieldId: selectedField.id, value: multiValue }]);
    setOpen(false);
  }, [multiValue, onTokensChange, selectedField, singleUseFieldIds, tokens]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button size={size} disabled={disabled} icon={<IconFilter2 />}>
          {label}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={MENU_SIDE_OFFSET}
        className={cn('w-64', selectedField ? 'p-3' : 'p-0')}
        initialFocus={false}
        finalFocus={() => {
          if (skipCloseFocusRef.current) {
            skipCloseFocusRef.current = false;
            return false;
          }
          return true;
        }}
      >
        <div className={cn('grid', selectedField && 'gap-3')}>
          {selectedField && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                aria-label="Back to properties"
                className={cn(quietTextHover, controlStateColorTransition)}
                onClick={reset}
              >
                <IconArrowLeft className="size-icon-md" />
              </button>
              <IconFilter1 className="size-icon-md shrink-0 text-muted-foreground" />
              <Txt as="span" variant="caption" tone="muted">{`${selectedField.label} is`}</Txt>
            </div>
          )}

          {!selectedField && (
            // 80dvh of rows plus the padding the popover had around them.
            <MenuScrollArea maxHeight="calc(80dvh + 0.5rem)">
              <div
                role="menu"
                onKeyDown={e => {
                  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
                  const buttons = Array.from(
                    e.currentTarget.querySelectorAll<HTMLButtonElement>('[data-filter-item]:not([disabled])'),
                  );
                  if (buttons.length === 0) return;
                  e.preventDefault();
                  const active = document.activeElement as HTMLElement | null;
                  const current = buttons.findIndex(b => b === active);
                  let next: number;
                  if (e.key === 'Home') next = 0;
                  else if (e.key === 'End') next = buttons.length - 1;
                  else if (e.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % buttons.length;
                  else next = current <= 0 ? buttons.length - 1 : current - 1;
                  buttons[next]?.focus();
                }}
              >
                <>
                  {visibleFields.length > 0 ? (
                    visibleFields.map(f => {
                      const used = singleUseFieldIds.has(f.id);
                      if (f.kind === 'pick-multi') {
                        return (
                          <PickMultiMenuItem
                            key={f.id}
                            field={f}
                            tokens={tokens}
                            onChange={replacePickMultiToken}
                            open={openPickMultiFieldId === f.id}
                            onToggle={togglePickMulti}
                            onClose={closePickMulti}
                          />
                        );
                      }
                      return (
                        <FilterMenuButton
                          key={f.id}
                          className={cn(menuItemButtonClass, 'group')}
                          disabled={used}
                          onClick={() => {
                            setError(undefined);
                            if (f.kind === 'text') {
                              onTokensChange([...tokens, { fieldId: f.id, value: '' }]);
                              onStartTextFilter?.(f.id);
                              skipCloseFocusRef.current = true;
                              setOpen(false);
                              return;
                            }
                            setFieldId(f.id);
                          }}
                        >
                          <span className="truncate">{f.label}</span>
                          {used ? (
                            <span className="ml-auto text-muted-foreground">In use</span>
                          ) : (
                            <span
                              className={cn(
                                menuItemTrailingIconClass,
                                'text-muted-foreground opacity-0 group-hover:opacity-100 group-focus:opacity-100',
                              )}
                            >
                              <IconPlusMedium />
                            </span>
                          )}
                        </FilterMenuButton>
                      );
                    })
                  ) : (
                    <div className={menuEmptyClass}>No matching property.</div>
                  )}
                </>
              </div>
            </MenuScrollArea>
          )}

          {selectedField && (
            <Field invalid={Boolean(error)}>
              <Combobox
                multiple
                options={selectedField.options ?? []}
                value={multiValue}
                onValueChange={v => {
                  setMultiValue(v);
                  setError(undefined);
                }}
                placeholder={selectedField.placeholder ?? `Choose ${selectedField.label}`}
                searchPlaceholder={`Search ${selectedField.label.toLowerCase()}`}
                emptyText={selectedField.emptyText ?? 'No option found.'}
                size="md"
                aria-label={selectedField.label}
              />
              <FieldError>{error}</FieldError>
            </Field>
          )}

          {selectedField && (
            <div className="flex items-center justify-end gap-2">
              <Button icon={<IconCrossMedium />} variant="ghost" size="md" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button icon={<IconFilter2 />} size="md" onClick={commit}>
                Add filter
              </Button>
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

type PickMultiField = Extract<PropertyFilterField, { kind: 'pick-multi' }>;

type PickMultiMenuItemProps = {
  field: PickMultiField;
  tokens: PropertyFilterToken[];
  onChange: (fieldId: string, value: string | string[]) => void;
  open: boolean;
  onToggle: (fieldId: string) => void;
  onClose: () => void;
};

/**
 * A property-picker menu item that opens a separate Radix popover (portaled to
 * the side) with a radio group (single-select) or checkbox list (multi-select,
 * `field.multi === true`). Open/close is driven by explicit click / keyboard
 * press; the panel only closes when the user clicks outside, presses Escape,
 * or clicks the row again to toggle it off.
 */
function PickMultiMenuItem({ field, tokens, onChange, open, onToggle, onClose }: PickMultiMenuItemProps) {
  const contentRef = useRef<HTMLDivElement>(null);

  return (
    <Popover
      open={open}
      onOpenChange={next => {
        if (next) onToggle(field.id);
        else onClose();
      }}
    >
      <PopoverTrigger asChild>
        <FilterMenuButton
          className={menuItemButtonClass}
          onKeyDown={e => {
            if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
            if (!open) onToggle(field.id);
            e.preventDefault();
            requestAnimationFrame(() => {
              const first = contentRef.current?.querySelector<HTMLElement>(
                'input, button, [tabindex]:not([tabindex="-1"])',
              );
              first?.focus();
            });
          }}
        >
          {open && <IconChevronRightMedium className="text-muted-foreground" />}
          <span className="truncate">{field.label}</span>
          {!open && (
            <span className={cn(menuItemTrailingIconClass, 'text-muted-foreground')}>
              <IconChevronRightMedium />
            </span>
          )}
        </FilterMenuButton>
      </PopoverTrigger>
      <PopoverContent
        ref={contentRef}
        side="right"
        align="start"
        sideOffset={MENU_SIDE_OFFSET}
        className="w-64 p-0"
        initialFocus={false}
        onKeyDown={e => {
          if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
          const items = Array.from(
            e.currentTarget.querySelectorAll<HTMLElement>('[data-pick-multi-item]:not([disabled])'),
          );
          if (items.length === 0) return;
          e.preventDefault();
          e.stopPropagation();
          const active = document.activeElement as HTMLElement | null;
          const current = items.findIndex(el => el === active);
          let next: number;
          if (e.key === 'Home') next = 0;
          else if (e.key === 'End') next = items.length - 1;
          else if (e.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % items.length;
          else next = current <= 0 ? items.length - 1 : current - 1;
          items[next]?.focus();
        }}
        data-pick-multi-panel
      >
        <PickMultiPanel field={field} tokens={tokens} onChange={onChange} />
      </PopoverContent>
    </Popover>
  );
}
