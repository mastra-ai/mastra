'use client';

import type { BatchInsertDatasetItemsParams, DatasetRecord } from '@mastra/client-js';
import { useState } from 'react';
import { keepValidItems } from '../../utils/csv-import';
import { CsvImportComplete } from './csv-import-complete';
import { CsvImportFailed } from './csv-import-failed';
import { CsvImportMapping } from './csv-import-mapping';
import { CsvImportPreview } from './csv-import-preview';
import { CsvImportReview } from './csv-import-review';
import { CsvImportUpload } from './csv-import-upload';
import { useCsvImportWizard } from './use-csv-import-wizard';
import type { CsvImportState } from './use-csv-import-wizard';
import { Dialog, DialogContent } from '@/ds/components/Dialog';
import { toast } from '@/utils/toast';

export interface CSVImportDialogProps {
  /** The dataset's schemas: the rows are validated against them before the import. */
  dataset: Pick<DatasetRecord, 'inputSchema' | 'groundTruthSchema'>;
  /** Adds the valid rows to the dataset; the dialog reports how many made it. */
  onImport: (items: BatchInsertDatasetItemsParams['items']) => Promise<void>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess?: () => void;
}

const rows = (count: number) => `${count} row${count === 1 ? '' : 's'}`;

/** Import dataset items from a CSV file: upload, preview, map the columns, review, import. */
export function CSVImportDialog({ dataset, onImport, open, onOpenChange, onSuccess }: CSVImportDialogProps) {
  const { state, goTo, reset } = useCsvImportWizard();
  // The review stays up while the host adds the rows: its Import button shows the import running.
  const [importing, setImporting] = useState(false);

  const runImport = async (review: Extract<CsvImportState, { step: 'review' }>) => {
    const valid = keepValidItems(review.items, review.validation).map(({ input, groundTruth, metadata }) => ({
      input,
      groundTruth,
      metadata,
    }));
    const skipped = review.validation.invalidCount;
    setImporting(true);
    try {
      await onImport(valid);
      goTo({ step: 'complete', imported: valid.length, skipped });
    } catch (error) {
      const reason = error instanceof Error && error.message ? error.message : 'The import failed.';
      goTo({ step: 'failed', count: valid.length, reason });
    } finally {
      setImporting(false);
    }
  };

  const finish = (complete: Extract<CsvImportState, { step: 'complete' }>) => {
    const skippedNote = complete.skipped > 0 ? ` (${complete.skipped} skipped)` : '';
    toast.success(`Imported ${rows(complete.imported)}${skippedNote}`);
    onOpenChange(false);
    onSuccess?.();
  };

  const step = (() => {
    switch (state.step) {
      case 'upload':
        return <CsvImportUpload onParsed={csv => goTo({ step: 'preview', csv })} />;
      case 'preview':
        return (
          <CsvImportPreview
            csv={state.csv}
            onBack={reset}
            onNext={() => goTo({ step: 'mapping', csv: state.csv, mapping: state.mapping })}
          />
        );
      case 'mapping':
        return (
          <CsvImportMapping
            csv={state.csv}
            schemas={dataset}
            initialMapping={state.mapping}
            onBack={mapping => goTo({ step: 'preview', csv: state.csv, mapping })}
            onMapped={(mapping, items, validation) =>
              goTo({ step: 'review', csv: state.csv, mapping, items, validation })
            }
          />
        );
      case 'review':
        return (
          <CsvImportReview
            validation={state.validation}
            hasSchemas={Boolean(dataset.inputSchema || dataset.groundTruthSchema)}
            onBack={() => goTo({ step: 'mapping', csv: state.csv, mapping: state.mapping })}
            onImport={() => void runImport(state)}
          />
        );
      case 'complete':
        return <CsvImportComplete imported={state.imported} onDone={() => finish(state)} />;
      case 'failed':
        return <CsvImportFailed count={state.count} reason={state.reason} onClose={() => onOpenChange(false)} />;
    }
  })();

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      pending={importing}
      // Back to the first step once the dialog has finished closing, so it never flashes during the exit.
      onOpenChangeComplete={isOpen => {
        if (!isOpen) reset();
      }}
    >
      <DialogContent size="lg">{step}</DialogContent>
    </Dialog>
  );
}
