import { Txt } from '@/ds/components/Txt';

export function AllRowsValidNotice({ totalRows }: { totalRows: number }) {
  return (
    <div className="rounded-md border border-success-edge bg-success-subtle p-3">
      <div className="flex items-center gap-2 text-success-subtle-foreground">
        <Txt as="span" variant="heading">
          ✓
        </Txt>
        <Txt as="span" variant="label" className="block">
          All {totalRows} row{totalRows === 1 ? ' is' : 's are'} valid
        </Txt>
      </div>
    </div>
  );
}
