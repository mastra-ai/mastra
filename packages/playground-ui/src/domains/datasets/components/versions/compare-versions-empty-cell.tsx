import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { IconCircleBanSign } from '@/ds/icons/central/IconCircleBanSign';

export function CompareVersionsEmptyCell({ red = false, tooltip }: { red?: boolean; tooltip: string }) {
  return (
    <Tooltip>
      <TooltipTrigger focusable render={<span />} role="img" aria-label={tooltip}>
        <IconCircleBanSign tone={red ? 'destructive' : 'faint'} className="size-icon-lg" />
      </TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  );
}
