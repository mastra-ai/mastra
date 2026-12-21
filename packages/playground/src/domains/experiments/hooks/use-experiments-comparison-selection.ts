import type { DatasetExperiment } from '@mastra/client-js';
import { MAX_COMPARED_EXPERIMENTS } from '@mastra/playground-ui/domains/experiments';
import { useState } from 'react';

type ExperimentRef = Pick<DatasetExperiment, 'id' | 'datasetId'>;

/** Why Compare is disabled for these picks, or `undefined` when they can be compared. */
export function compareDisabledReason(selected: ExperimentRef[]): string | undefined {
  if (selected.length < 2) return 'Select at least two experiments to compare';
  if (selected.some(experiment => !experiment.datasetId)) return 'Only experiments with a dataset can be compared';
  if (new Set(selected.map(experiment => experiment.datasetId)).size !== 1) {
    return 'Only experiments from the same dataset can be compared';
  }
  return undefined;
}

/** The compare page of these picks: the first is the baseline, the others its contenders. */
export function comparePath(selected: ExperimentRef[]): string | undefined {
  const [baseline, ...contenders] = selected;
  if (!baseline?.datasetId || compareDisabledReason(selected)) return undefined;
  const query = new URLSearchParams({ dataset: baseline.datasetId, baseline: baseline.id });
  for (const contender of contenders) query.append('contender', contender.id);
  return `/experiments/compare?${query.toString()}`;
}

/**
 * The experiments picked for comparison, among the listed ones. The first pick is the baseline: its dataset
 * decides which experiments can join. Picks whose experiment left the list (e.g. after a refetch) are ignored.
 */
export function useExperimentsComparisonSelection(experiments: DatasetExperiment[]) {
  const [pickedIds, setPickedIds] = useState<string[]>([]);
  const byId = new Map(experiments.map(experiment => [experiment.id, experiment]));
  const selected = pickedIds.flatMap(id => byId.get(id) ?? []);

  // At the cap: keep the earlier picks (the first is the baseline), replace the most recent one.
  const toggle = (experimentId: string) =>
    setPickedIds(current => {
      const listed = current.filter(id => byId.has(id));
      if (listed.includes(experimentId)) return listed.filter(id => id !== experimentId);
      if (listed.length >= MAX_COMPARED_EXPERIMENTS) {
        return [...listed.slice(0, MAX_COMPARED_EXPERIMENTS - 1), experimentId];
      }
      return [...listed, experimentId];
    });

  // Any listed pick clears; otherwise pick the listed experiments sharing the first one's dataset, up to the cap.
  // Picks that left the list don't count, so select-all still selects after the list changes.
  const toggleAll = (listedIds: string[]) => {
    const datasetId = byId.get(listedIds[0])?.datasetId;
    setPickedIds(current =>
      current.some(id => byId.has(id))
        ? []
        : listedIds.filter(id => byId.get(id)?.datasetId === datasetId).slice(0, MAX_COMPARED_EXPERIMENTS),
    );
  };

  return { selected, toggle, toggleAll, clear: () => setPickedIds([]) };
}
