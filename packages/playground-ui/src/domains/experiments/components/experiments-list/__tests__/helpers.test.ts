import { describe, expect, it } from 'vitest';

import { completedExperiment, experiments, modelBExperiment } from '../../__tests__/fixtures/experiments';
import { datasetLabel, filterExperiments, newestFirst } from '../helpers';

const noFilters = { search: '', statusFilter: 'all', datasetFilter: 'all' };
const ids = (list: { id: string }[]) => list.map(experiment => experiment.id);

describe('filterExperiments', () => {
  describe('when no filter is set', () => {
    it('keeps every experiment in its order', () => {
      expect(ids(filterExperiments(experiments, noFilters))).toEqual(ids(experiments));
    });
  });

  describe('when a search term is set', () => {
    it('keeps the experiments whose name matches', () => {
      expect(ids(filterExperiments(experiments, { ...noFilters, search: 'model-b' }))).toEqual([modelBExperiment.id]);
    });

    it('matches the dataset name the host knows', () => {
      const datasetNames = new Map([['dataset-1', 'Support tickets']]);

      expect(filterExperiments(experiments, { ...noFilters, search: 'support' }, datasetNames)).toHaveLength(
        experiments.length,
      );
    });
  });

  describe('when a status is picked', () => {
    it('keeps the experiments in that status', () => {
      const running = { ...completedExperiment, id: 'running-1', status: 'running' as const };

      expect(ids(filterExperiments([...experiments, running], { ...noFilters, statusFilter: 'running' }))).toEqual([
        'running-1',
      ]);
    });
  });

  describe('when a dataset is picked', () => {
    it('keeps the experiments of that dataset', () => {
      const other = { ...completedExperiment, id: 'other-1', datasetId: 'dataset-2' };

      expect(ids(filterExperiments([...experiments, other], { ...noFilters, datasetFilter: 'dataset-2' }))).toEqual([
        'other-1',
      ]);
    });
  });
});

describe('newestFirst', () => {
  it('orders the experiments by creation date, newest first', () => {
    expect(ids(newestFirst(experiments))).toEqual(ids(experiments).toReversed());
  });

  it('leaves the given list untouched', () => {
    const list = [...experiments];

    newestFirst(list);

    expect(ids(list)).toEqual(ids(experiments));
  });
});

describe('datasetLabel', () => {
  describe('when the experiment ran on a dataset the host named', () => {
    it('returns the dataset name', () => {
      expect(datasetLabel(completedExperiment, new Map([['dataset-1', 'Support tickets']]))).toBe('Support tickets');
    });
  });

  describe('when the dataset is not among the names', () => {
    it('returns its short id', () => {
      const experiment = { ...completedExperiment, datasetId: 'd47a5e70-0000-0000-0000-000000000009' };

      expect(datasetLabel(experiment, new Map())).toBe('d47a5e70');
    });
  });

  describe('when the experiment ran without a dataset', () => {
    it('returns a dash', () => {
      expect(datasetLabel({ ...completedExperiment, datasetId: null }, new Map())).toBe('—');
    });
  });
});
