import type { ArrayElementWrapperProps } from '@autoform/react';
import { useContext, useRef } from 'react';
import { useFormContext, useWatch } from 'react-hook-form';
import { ArrayAddButtonContext, FieldPathContext, FormReadOnlyContext } from '../field-context';
import { useSectionDisclosure } from '../use-section-disclosure';
import { isPlainObject } from '../utils';
import { Button } from '@/ds/components/Button';
import { CardInset } from '@/ds/components/Card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ds/components/Collapsible';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { Txt } from '@/ds/components/Txt';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { TrashIcon } from '@/ds/icons/TrashIcon';

const HUMAN_SUMMARY_KEYS = ['title', 'name', 'label'];

function firstFilledText(values: unknown[]) {
  return values.find((value): value is string => typeof value === 'string' && value.trim().length > 0);
}

function itemSummary(value: unknown) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (!isPlainObject(value)) return undefined;
  return firstFilledText(HUMAN_SUMMARY_KEYS.map(key => value[key])) ?? firstFilledText(Object.values(value));
}

export function ArrayElementWrapper({ children, onRemove, index }: ArrayElementWrapperProps) {
  const path = useContext(FieldPathContext);
  const readOnly = useContext(FormReadOnlyContext);
  const addButtonRef = useContext(ArrayAddButtonContext);
  const { control } = useFormContext();
  const value: unknown = useWatch({ control, name: path });
  const summary = itemSummary(value);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { expanded, invalid, setExpanded } = useSectionDisclosure(path, !summary);
  const itemLabel = `Item ${index + 1}${summary ? `: ${summary}` : ''}`;

  return (
    <Collapsible open={expanded} onOpenChange={setExpanded} render={<CardInset flush />}>
      <div className="flex min-w-0 items-center gap-1 pr-1">
        <CollapsibleTrigger
          ref={triggerRef}
          aria-label={invalid ? `${itemLabel}, Needs input` : itemLabel}
          variant="caption"
          inset="sm"
          className="min-h-11 min-w-0 flex-1"
        >
          <DisclosureChevron direction="right" tone="muted" className="size-3.5" />
          <span className="shrink-0 text-muted-foreground">Item {index + 1}</span>
          {summary && (
            <span className="truncate text-foreground" title={summary}>
              {summary}
            </span>
          )}
          {invalid && (
            <Txt as="span" variant="meta" tone="destructive" className="ml-auto shrink-0">
              Needs input
            </Txt>
          )}
        </CollapsibleTrigger>
        {!readOnly && (
          <Button
            type="button"
            variant="ghost"
            size="icon-md"
            className="size-11"
            aria-label={`Remove item ${index + 1}`}
            onClick={() => {
              onRemove();
              addButtonRef?.current?.focus();
            }}
          >
            <TrashIcon />
          </Button>
        )}
      </div>
      <CollapsibleContent keepMounted divided>
        <div className="p-3">
          {children}
          {!readOnly && (
            <div className="flex justify-end pt-2">
              <Button
                type="button"
                className="min-h-11"
                aria-label={`Done editing item ${index + 1}`}
                onClick={() => {
                  setExpanded(false);
                  triggerRef.current?.focus();
                }}
                icon={<IconCheckmark2Medium />}
              >
                Done
              </Button>
            </div>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
