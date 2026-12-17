import { useCallback, useState } from 'react';
import { MAX_IMPORT_LABEL } from '../../utils/json-validation';
import { Txt } from '@/ds/components/Txt';
import { IconArrowOutOfBox } from '@/ds/icons/central/IconArrowOutOfBox';
import { cn } from '@/utils/cn';

export function Dropzone({ onFileSelect, disabled }: { onFileSelect: (file: File) => void; disabled: boolean }) {
  const [isDragOver, setIsDragOver] = useState(false);

  const handleFileChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const selected = e.target.files?.[0];
      if (selected) {
        onFileSelect(selected);
      }
      // Reset input so the same file can be selected again
      e.target.value = '';
    },
    [onFileSelect],
  );

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setIsDragOver(false);
      if (disabled) return;

      const dropped = e.dataTransfer.files?.[0];
      if (dropped) {
        onFileSelect(dropped);
      }
    },
    [disabled, onFileSelect],
  );

  return (
    <div
      data-testid="json-dropzone"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={cn(
        'relative flex flex-1 flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border bg-card px-4 py-6 text-center',
        'hover:border-success-edge hover:bg-success-subtle',
        isDragOver && 'border-success-edge bg-success-subtle',
        disabled && 'cursor-wait opacity-60',
      )}
    >
      <input
        type="file"
        accept=".json,application/json"
        aria-label="Choose a JSON file"
        onChange={handleFileChange}
        disabled={disabled}
        className="absolute inset-0 cursor-pointer opacity-0"
      />
      <div className="flex size-9 items-center justify-center rounded-md bg-nested text-muted-foreground">
        <IconArrowOutOfBox className="size-icon-md" />
      </div>
      <div className="flex flex-col gap-1">
        <Txt tone="ink">Drop a JSON file here</Txt>
        <Txt variant="caption" tone="muted">
          or <span className="underline">choose a file</span> from your computer
        </Txt>
      </div>
      <Txt variant="meta" tone="muted">
        .json files containing an array of items, up to {MAX_IMPORT_LABEL}
      </Txt>
    </div>
  );
}
