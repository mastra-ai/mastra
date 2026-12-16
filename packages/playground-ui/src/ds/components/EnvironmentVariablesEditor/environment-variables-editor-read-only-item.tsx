import { use, useState } from 'react';
import type { ReactNode } from 'react';

import { EnvironmentVariablesEditorReadOnlyListContext } from './environment-variables-editor-context';
import type { EnvironmentVariablesEditorReadOnlyItemProps } from './environment-variables-editor.types';
import { Button } from '@/ds/components/Button';
import { CopyButton } from '@/ds/components/CopyButton';
import { DataList } from '@/ds/components/DataList/data-list';
import { Txt } from '@/ds/components/Txt';
import { IconCodeBrackets } from '@/ds/icons/central/IconCodeBrackets';
import { IconEyeOpen } from '@/ds/icons/central/IconEyeOpen';
import { IconEyeSlash } from '@/ds/icons/central/IconEyeSlash';
import { cn } from '@/lib/utils';

export function EnvironmentVariablesEditorReadOnlyItem({
  className,
  name,
  value,
  copyValue,
  copyLabel = 'Copy value',
  updatedAt,
  revealed,
  defaultRevealed,
  onRevealedChange,
  actor,
  icon,
  ...props
}: EnvironmentVariablesEditorReadOnlyItemProps) {
  const { showIcon } = use(EnvironmentVariablesEditorReadOnlyListContext);
  const [uncontrolledRevealed, setUncontrolledRevealed] = useState(defaultRevealed ?? false);
  const isRevealed = revealed ?? uncontrolledRevealed;
  const displayedValue = isRevealed ? value : '************';
  const leadingIcon = icon ?? <IconCodeBrackets />;
  const resolvedCopyValue = copyValue ?? getCopyableReadOnlyValue(value);
  const copyableValue = isRevealed ? resolvedCopyValue : undefined;

  function toggleRevealed() {
    const nextRevealed = !isRevealed;

    if (revealed === undefined) {
      setUncontrolledRevealed(nextRevealed);
    }

    onRevealedChange?.(nextRevealed);
  }

  return (
    <DataList.RowStatic className={cn('min-h-14', className)} {...props}>
      {showIcon && (
        <DataList.Cell className="justify-items-center overflow-visible">
          <span className="flex size-7 items-center justify-center rounded-full border border-border text-muted-foreground [&>svg]:size-icon-sm">
            {leadingIcon}
          </span>
        </DataList.Cell>
      )}

      <DataList.TextCell font="mono" className="text-caption text-foreground">
        {name}
      </DataList.TextCell>

      <DataList.Cell className="min-w-0">
        {value !== undefined && (
          <span className="flex min-w-0 items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={isRevealed ? 'Hide value' : 'Show value'}
              onClick={toggleRevealed}
            >
              {isRevealed ? <IconEyeSlash aria-hidden /> : <IconEyeOpen aria-hidden />}
            </Button>
            <span className="group relative flex min-w-0 flex-1 items-center">
              <Txt
                as="span"
                variant="meta"
                tone="muted"
                font="mono"
                className={cn('block min-w-0 flex-1 truncate', copyableValue && 'pr-control-sm')}
              >
                {displayedValue}
              </Txt>
              {copyableValue && (
                <CopyButton
                  content={copyableValue}
                  variant="ghost"
                  label="value"
                  tooltip={copyLabel}
                  className="absolute right-0 opacity-0 transition-opacity group-hover:opacity-100 focus:opacity-100 focus-visible:opacity-100"
                />
              )}
            </span>
          </span>
        )}
      </DataList.Cell>

      <DataList.Cell className="min-w-0 justify-items-end text-meta text-muted-foreground">
        {(updatedAt || actor) && (
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate">{updatedAt}</span>
            {actor}
          </span>
        )}
      </DataList.Cell>
    </DataList.RowStatic>
  );
}

function getCopyableReadOnlyValue(value: ReactNode) {
  if (typeof value === 'string' || typeof value === 'number') {
    return String(value);
  }

  return undefined;
}
