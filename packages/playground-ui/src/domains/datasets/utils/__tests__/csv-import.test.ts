import { describe, expect, it } from 'vitest';
import { csvRowsToItems, keepValidItems } from '../csv-import';
import { validateCsvRows } from '../csv-validation';

const csv = {
  headers: ['question', 'context', 'answer', 'source', 'notes'],
  data: [
    { question: 'What is 2+2?', context: 'math', answer: '4', source: 'quiz', notes: 'easy' },
    { question: 'Capital of France?', context: 'geo', answer: 'Paris', source: 'atlas', notes: '' },
  ],
};

describe('csvRowsToItems', () => {
  describe('when one column is the input and one the ground truth', () => {
    it('takes their values as they are, numbered from the second line of the file', () => {
      const items = csvRowsToItems(csv, { question: 'input', answer: 'groundTruth' });

      expect(items[0]).toEqual({ rowNumber: 2, input: 'What is 2+2?', groundTruth: '4' });
      expect(items[1]?.rowNumber).toBe(3);
    });
  });

  describe('when several columns make the input', () => {
    it('keys the input by column', () => {
      const [first] = csvRowsToItems(csv, { question: 'input', context: 'input' });

      expect(first?.input).toEqual({ question: 'What is 2+2?', context: 'math' });
    });
  });

  describe('when several columns make the ground truth', () => {
    it('keys the ground truth by column', () => {
      const [first] = csvRowsToItems(csv, { question: 'input', answer: 'groundTruth', notes: 'groundTruth' });

      expect(first?.groundTruth).toEqual({ answer: '4', notes: 'easy' });
    });
  });

  describe('when columns are mapped to metadata', () => {
    it('keys the metadata by column', () => {
      const [first] = csvRowsToItems(csv, { question: 'input', source: 'metadata', notes: 'metadata' });

      expect(first?.metadata).toEqual({ source: 'quiz', notes: 'easy' });
    });
  });

  describe('when no column is mapped to ground truth or metadata', () => {
    it('leaves them out', () => {
      const [first] = csvRowsToItems(csv, { question: 'input', notes: 'ignore' });

      expect(first).toEqual({ rowNumber: 2, input: 'What is 2+2?' });
    });
  });
});

describe('keepValidItems', () => {
  it('keeps the items whose row passed the schema validation, with their metadata', () => {
    const items = csvRowsToItems(csv, { question: 'input', source: 'metadata' });
    const validation = validateCsvRows(items, { type: 'string', minLength: 15 }, undefined);

    expect(keepValidItems(items, validation)).toEqual([
      { rowNumber: 3, input: 'Capital of France?', metadata: { source: 'atlas' } },
    ]);
  });
});
