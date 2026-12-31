// @vitest-environment jsdom
import type { DatasetRecord } from '@mastra/client-js';
import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CSVImportDialog } from '../csv-import-dialog';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders } from '@/test/render';

const noSchemas: Pick<DatasetRecord, 'inputSchema' | 'groundTruthSchema'> = {};
const withInputSchema: Pick<DatasetRecord, 'inputSchema' | 'groundTruthSchema'> = {
  inputSchema: { type: 'object', properties: { question: { type: 'string' } } },
};

const csvFile = () => new File(['question,answer\nWhat is 2+2?,4\n'], 'items.csv', { type: 'text/csv' });

const renderDialog = (dataset: Pick<DatasetRecord, 'inputSchema' | 'groundTruthSchema'>) =>
  renderWithProviders(<CSVImportDialog open onOpenChange={vi.fn()} dataset={dataset} onImport={vi.fn()} />);

/** Uploads the CSV and moves on to the column mapping. */
const reachMapping = async () => {
  fireEvent.change(screen.getByLabelText('CSV file'), { target: { files: [csvFile()] } });
  fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
  await screen.findByText('Drag columns to assign them to dataset fields');
};

describe('CSVImportDialog', () => {
  describe('when the user maps the columns of a CSV', () => {
    it('sends no request of its own', async () => {
      const requests = recordRequests();
      renderDialog(noSchemas);

      await reachMapping();

      expect(requests).toEqual([]);
    });
  });

  describe('when the host dataset has schemas', () => {
    it('validates the rows against them before the import', async () => {
      renderDialog(withInputSchema);

      await reachMapping();

      expect(screen.getByRole('button', { name: 'Validate' })).toBeTruthy();
    });
  });

  describe('when the host dataset has no schema', () => {
    it('goes straight on to the import', async () => {
      renderDialog(noSchemas);

      await reachMapping();

      expect(screen.getByRole('button', { name: 'Next' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Validate' })).toBeNull();
    });
  });
});
