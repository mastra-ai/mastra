import type { ReactNode } from 'react';
import { DataList } from '@/ds/components/DataList';

const columns = 'minmax(12rem,1.5fr) minmax(7rem,0.6fr) minmax(8rem,0.7fr) minmax(8rem,0.7fr) minmax(12rem,1fr)';

/** The agents list's columns and header, around its rows or its loading rows. */
export function EntityIndexListFrame({ children }: { children: ReactNode }) {
  return (
    <section aria-label="Trace Intelligence agents" className="min-h-0">
      <DataList columns={columns} fit="container">
        <DataList.Top>
          <DataList.TopCell>Agent</DataList.TopCell>
          <DataList.TopCell>Traces</DataList.TopCell>
          <DataList.TopCell>Signals set</DataList.TopCell>
          <DataList.TopCell>Status</DataList.TopCell>
          <DataList.TopCell>Updated</DataList.TopCell>
        </DataList.Top>
        {children}
      </DataList>
    </section>
  );
}
