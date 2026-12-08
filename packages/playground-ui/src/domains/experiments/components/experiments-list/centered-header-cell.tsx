import { DataList } from '@/ds/components/DataList';

export function CenteredHeaderCell({ children }: { children: string }) {
  return <DataList.TopCell align="center">{children}</DataList.TopCell>;
}
