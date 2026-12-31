import { DataList } from '@/ds/components/DataList';

/** Under the header when no listed experiment matches the host's filters and no page is left to load. */
export function ExperimentsListNoMatch() {
  return <DataList.NoMatch message="No experiments match your filters" />;
}
