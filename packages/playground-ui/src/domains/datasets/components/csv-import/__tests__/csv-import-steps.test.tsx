// @vitest-environment jsdom
import { fireEvent, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { CsvValidationResult } from '../../../utils/csv-validation';
import { CsvImportComplete, CsvImportProgress } from '../csv-import-outcome';
import { CsvImportReview } from '../csv-import-review';
import { Dialog, DialogContent } from '@/ds/components/Dialog';
import { renderWithProviders } from '@/test/render';

const inDialog = (step: ReactNode) =>
  renderWithProviders(
    <Dialog open>
      <DialogContent size="lg">{step}</DialogContent>
    </Dialog>,
  );

const allValid: CsvValidationResult = {
  validCount: 3,
  invalidCount: 0,
  validRows: [],
  invalidRows: [],
  totalRows: 3,
};

const someInvalid: CsvValidationResult = {
  validCount: 2,
  invalidCount: 1,
  validRows: [],
  invalidRows: [
    {
      rowNumber: 4,
      field: 'input',
      errors: [{ path: '/', code: 'invalid_type', message: 'Expected string' }],
      data: 1,
    },
  ],
  totalRows: 3,
};

describe('CsvImportReview', () => {
  describe('when every row passes the schemas', () => {
    it('says so and imports every row', () => {
      const onImport = vi.fn();
      inDialog(<CsvImportReview validation={allValid} hasSchemas onBack={vi.fn()} onImport={onImport} />);

      expect(screen.getByText('All 3 rows are valid')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Import 3 rows' }));
      expect(onImport).toHaveBeenCalledOnce();
    });
  });

  describe('when some rows fail the schemas', () => {
    it('says how many are skipped and imports only the valid ones', () => {
      inDialog(<CsvImportReview validation={someInvalid} hasSchemas onBack={vi.fn()} onImport={vi.fn()} />);

      expect(screen.getByText('1 row will be skipped')).toBeTruthy();
      expect(screen.getByText('2 of 3 rows will be imported')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Import 2 valid rows' })).toBeTruthy();
    });
  });

  describe('when the dataset has no schema', () => {
    it('says no validation was needed', () => {
      inDialog(<CsvImportReview validation={allValid} hasSchemas={false} onBack={vi.fn()} onImport={vi.fn()} />);

      expect(screen.getByText('Ready to import. No schema validation required.')).toBeTruthy();
    });
  });
});

describe('CsvImportProgress', () => {
  it('says how many items are being imported, without actions', () => {
    inDialog(<CsvImportProgress total={2} />);

    expect(screen.getByText('Importing 2 items...')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
  });
});

describe('CsvImportComplete', () => {
  describe('when the host added every item', () => {
    it('says how many were imported', () => {
      inDialog(<CsvImportComplete imported={2} failed={0} onDone={vi.fn()} />);

      expect(screen.getByText('2 items imported')).toBeTruthy();
      expect(screen.queryByText(/error/)).toBeNull();
    });
  });

  describe('when the host failed to add them', () => {
    it('counts the errors', () => {
      inDialog(<CsvImportComplete imported={0} failed={2} onDone={vi.fn()} />);

      expect(screen.getByText('(2 errors)')).toBeTruthy();
    });
  });
});
