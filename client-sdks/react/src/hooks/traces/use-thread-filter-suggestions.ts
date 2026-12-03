import { useEntityNames } from './use-entity-names';
import { useEnvironments } from './use-environments';

/** Pick lists offer an empty list while the names load. */
const NO_NAMES: string[] = [];

/** What a threads filter bar suggests (`useThreadsFilterBarFields` in `@mastra/playground-ui`). */
export type ThreadFilterSuggestions = {
  /** Names of every entity (agents, tools, workflows…) threads can come from. */
  entityNames: string[];
  environments: string[];
};

/** A threads filter bar's suggestions, through the Mastra client: the entity names and the environments. */
export function useThreadFilterSuggestions(): ThreadFilterSuggestions {
  const { data: entityNames = NO_NAMES } = useEntityNames();
  const { data: environments = NO_NAMES } = useEnvironments();

  return { entityNames, environments };
}
