import { DataList } from '@/ds/components/DataList';
import { Txt } from '@/ds/components/Txt';

export function ExperimentUsageStateCells({ label, text }: { label: string; text: string }) {
  return (
    <>
      <DataList.Cell align="center">
        <Txt as="span" variant="caption" tone="muted" aria-label={label}>
          {text}
        </Txt>
      </DataList.Cell>
      <DataList.Cell align="center" aria-hidden>
        {null}
      </DataList.Cell>
      <DataList.Cell align="center" aria-hidden>
        {null}
      </DataList.Cell>
    </>
  );
}
