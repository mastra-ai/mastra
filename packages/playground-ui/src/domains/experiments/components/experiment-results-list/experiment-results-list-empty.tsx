import { DataList } from '@/ds/components/DataList';

/** Under the header when the host has no result to list. */
export function ExperimentResultsListEmpty({ message = 'No results yet' }: { message?: string }) {
  return <DataList.NoMatch message={message} />;
}
