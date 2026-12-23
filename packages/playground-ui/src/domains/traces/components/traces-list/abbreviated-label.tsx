import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';

/** An abbreviated header, spelled out on hover; the sort button already names the column for screen readers. */
export function AbbreviatedLabel({ abbreviation, title }: { abbreviation: string; title: string }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<span />}>{abbreviation}</TooltipTrigger>
      <TooltipContent>{title}</TooltipContent>
    </Tooltip>
  );
}
