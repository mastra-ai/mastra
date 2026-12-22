import type { ArrayWrapperProps } from '@autoform/react';
import { Children, useContext, useRef } from 'react';
import { ArrayAddButtonContext, FormReadOnlyContext } from '../field-context';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';
import { IconBrackets1 } from '@/ds/icons/central/IconBrackets1';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';

export function ArrayWrapper({ label, children, onAddItem }: ArrayWrapperProps) {
  const readOnly = useContext(FormReadOnlyContext);
  const count = Children.count(children);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  return (
    <div className="min-w-0">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5">
          <IconBrackets1 aria-hidden tone="muted" className="size-icon-sm" />
          <Txt as="span" variant="caption" tone="muted" numeric>
            {label} {count}
          </Txt>
        </h3>
        {!readOnly && (
          <Button
            icon={<IconPlusMedium />}
            ref={addButtonRef}
            type="button"
            variant="ghost"
            size="sm"
            aria-label={`Add ${label} item`}
            onClick={onAddItem}
          >
            Add item
          </Button>
        )}
      </div>
      {count === 0 ? (
        <div className="py-2">
          <Txt as="p" variant="caption" tone="muted">
            No items added
          </Txt>
        </div>
      ) : (
        <ArrayAddButtonContext value={addButtonRef}>
          <div className="flex flex-col gap-2">{children}</div>
        </ArrayAddButtonContext>
      )}
    </div>
  );
}
