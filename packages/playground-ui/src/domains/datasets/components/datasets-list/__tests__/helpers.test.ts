import { describe, expect, it } from 'vitest';

import { filterByExperiments, filterDatasets, getDatasetTagOptions } from '../helpers';
import { dataset, datasets, experiments, taggedDatasets } from './fixtures/datasets';

describe('getDatasetTagOptions', () => {
  describe('when datasets have overlapping tags', () => {
    it('offers each tag once in alphabetical order after the all-tags option', () => {
      expect(getDatasetTagOptions(taggedDatasets)).toEqual([
        { value: 'all', label: 'All tags' },
        { value: 'english', label: 'english' },
        { value: 'reviewed', label: 'reviewed' },
        { value: 'support', label: 'support' },
      ]);
    });
  });

  describe('when datasets have no tags', () => {
    it('offers only the all-tags option', () => {
      expect(getDatasetTagOptions([dataset('ds-a', 'Dataset A')])).toEqual([{ value: 'all', label: 'All tags' }]);
    });
  });
});

describe('filterDatasets', () => {
  describe('when searching with a different capitalization', () => {
    it('keeps only the matching dataset names', () => {
      expect(filterDatasets(datasets, { search: 'DATASET b', tagFilter: 'all' }).map(ds => ds.id)).toEqual(['ds-b']);
    });
  });

  describe('when filtering by a tag', () => {
    it('keeps only the datasets carrying it', () => {
      expect(filterDatasets(datasets, { search: '', tagFilter: 'english' }).map(ds => ds.id)).toEqual(['ds-a']);
    });
  });

  describe('when no dataset carries the tag', () => {
    it('keeps none', () => {
      expect(filterDatasets(datasets, { search: '', tagFilter: 'missing' })).toEqual([]);
    });
  });
});

describe('filterByExperiments', () => {
  describe('when keeping the datasets with experiments', () => {
    it('drops the datasets without any', () => {
      expect(filterByExperiments(datasets, 'with', experiments).map(ds => ds.id)).toEqual(['ds-a']);
    });
  });

  describe('when keeping the datasets without experiments', () => {
    it('drops the datasets with some', () => {
      expect(filterByExperiments(datasets, 'without', experiments).map(ds => ds.id)).toEqual(['ds-b']);
    });
  });

  describe('when keeping every dataset', () => {
    it('drops none', () => {
      expect(filterByExperiments(datasets, 'all', experiments)).toEqual(datasets);
    });
  });
});
