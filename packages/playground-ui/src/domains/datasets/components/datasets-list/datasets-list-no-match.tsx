import { DataList } from '@/ds/components/DataList';

/** Under the header when no listed dataset matches the host's filters and no page is left to load. */
export function DatasetsListNoMatch() {
  return <DataList.NoMatch message="No datasets match your filters" />;
}
