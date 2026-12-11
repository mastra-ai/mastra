import { DataPanel } from '@mastra/playground-ui/components/DataPanel';
import { useExperimentItemPanel } from '@mastra/playground-ui/domains/experiments';

/** The item panel's body when the open item has no result among the loaded ones and no page is left to load. */
export function UnloadedResult() {
  const { currentItemId } = useExperimentItemPanel();
  return <DataPanel.NoData>No loaded result for item "{currentItemId}".</DataPanel.NoData>;
}
