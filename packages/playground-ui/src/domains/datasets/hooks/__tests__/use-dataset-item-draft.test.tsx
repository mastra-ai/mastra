// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useDatasetItemDraft } from '../use-dataset-item-draft';

const apiRejection = new Error(
  'HTTP error! status: 400 - {"field":"input","errors":[{"path":"/city","message":"Required"}]}',
);

describe('useDatasetItemDraft', () => {
  it('starts from the initial draft and edits one field at a time', () => {
    const { result } = renderHook(() => useDatasetItemDraft(() => ({ input: '{}', groundTruth: '' })));

    act(() => result.current.edit('groundTruth')('"Paris"'));

    expect(result.current.draft).toEqual({ input: '{}', groundTruth: '"Paris"' });
  });

  describe('when the form refuses a field', () => {
    it('keeps the error until the next edit', () => {
      const { result } = renderHook(() => useDatasetItemDraft(() => ({ input: '' })));

      act(() => result.current.refuse({ field: 'input', message: 'Input is required' }));
      expect(result.current.errors.form).toEqual({ field: 'input', message: 'Input is required' });

      act(() => result.current.edit('input')('{}'));
      expect(result.current.errors.form).toBeUndefined();
    });
  });

  describe('when the API rejects the item with schema errors', () => {
    it('keeps them for their field until the next edit, and hands them back', () => {
      const { result } = renderHook(() => useDatasetItemDraft(() => ({ input: '{}' })));
      const expected = { field: 'input', errors: [{ path: '/city', message: 'Required' }] };

      let shown: unknown;
      act(() => {
        shown = result.current.showApiErrors(apiRejection);
      });

      expect(shown).toEqual(expected);
      expect(result.current.errors.api).toEqual(expected);

      act(() => result.current.edit('input')('{"city":"Paris"}'));
      expect(result.current.errors.api).toBeUndefined();
    });
  });

  describe('when the API rejects the item for another reason', () => {
    it('says it showed nothing, so the form can say why another way', () => {
      const { result } = renderHook(() => useDatasetItemDraft(() => ({ input: '{}' })));

      let shown: unknown = 'not called';
      act(() => {
        shown = result.current.showApiErrors(new Error('Network down'));
      });

      expect(shown).toBeUndefined();
      expect(result.current.errors.api).toBeUndefined();
    });
  });
});
