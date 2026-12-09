import type { JSONImportValidation, JSONPreviewRow } from '../../utils/json-validation';
import type { JSONSourceFile } from './json-source-panel';
import { Badge } from '@/ds/components/Badge';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';
import { IconArrowRotateClockwise } from '@/ds/icons/central/IconArrowRotateClockwise';
import { IconFileText } from '@/ds/icons/central/IconFileText';

export function FileCard({
  file,
  validation,
  onReplace,
  disabled,
}: {
  file: JSONSourceFile;
  validation: JSONImportValidation;
  onReplace: () => void;
  /** While the dialog imports, the source can no longer change. */
  disabled: boolean;
}) {
  const rows: JSONPreviewRow[] = 'rows' in validation ? validation.rows : [];
  const total = 'total' in validation ? validation.total : 0;
  const visibleRows = rows.slice(0, PREVIEW_ROW_COUNT);

  return (
    <div data-testid="json-file-card" className="rounded-lg border border-border">
      <div className="flex items-center gap-2 px-3 py-2">
        <IconFileText tone="muted" className="size-icon-md shrink-0" />
        <Txt as="span" variant="caption" tone="ink" font="mono" truncate className="min-w-0 flex-1">
          {file.name}
        </Txt>
        <Txt as="span" variant="meta" tone="muted" className="shrink-0">
          {formatFileSize(file.size)}
        </Txt>
        <Button icon={<IconArrowRotateClockwise />} variant="ghost" size="sm" onClick={onReplace} disabled={disabled}>
          Replace
        </Button>
      </div>

      {visibleRows.map(row => (
        <div
          key={row.index}
          className="grid grid-cols-[2rem_1fr_auto] items-center gap-2 border-t border-border px-3 py-1.5"
        >
          <Txt as="span" variant="meta" tone="muted">
            {row.index}
          </Txt>
          <Txt as="span" variant="caption" tone="ink" font="mono" truncate>
            {formatInput(row.input)}
          </Txt>
          {!row.hasInput ? (
            <Badge variant="destructive" size="xs">
              no input
            </Badge>
          ) : !row.hasGroundTruth ? (
            <Badge variant="warning" size="xs">
              no groundTruth
            </Badge>
          ) : null}
        </div>
      ))}

      {total > PREVIEW_ROW_COUNT && (
        <div className="border-t border-border px-3 py-1.5">
          <Txt as="p" variant="meta" tone="muted">
            + {total - PREVIEW_ROW_COUNT} more
          </Txt>
        </div>
      )}
    </div>
  );
}

export const PREVIEW_ROW_COUNT = 10;

function formatFileSize(bytes: number) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatInput(input: unknown) {
  return typeof input === 'string' ? input : (JSON.stringify(input) ?? '');
}
