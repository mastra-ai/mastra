import { DataList } from '@/ds/components/DataList';

export function ExperimentMetricCell({
  value,
  format,
}: {
  value?: number;
  format: (value: number) => string | undefined;
}) {
  const formatted = value === undefined ? undefined : format(value);
  return (
    <DataList.TextCell align="center" numeric>
      {formatted ?? <span className="text-subtle-foreground">—</span>}
    </DataList.TextCell>
  );
}
