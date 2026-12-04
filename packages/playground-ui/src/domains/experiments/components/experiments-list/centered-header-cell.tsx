import { DataList } from '@/ds/components/DataList';

export function CenteredHeaderCell({ children }: { children: string }) {
  return <DataList.TopCell className="text-center">{children}</DataList.TopCell>;
}
