import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { IconCircleBanSign } from '@/ds/icons/central/IconCircleBanSign';
import { focusRing } from '@/ds/primitives/transitions';
import { cn } from '@/utils/cn';

export function CompareVersionsEmptyCell({ red = false, tooltip }: { red?: boolean; tooltip: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span />}
        role="img"
        tabIndex={0}
        aria-label={tooltip}
        className={cn('rounded', focusRing)}
      >
        <IconCircleBanSign
          className={cn('size-icon-lg text-subtle-foreground', {
            'text-destructive-foreground': red,
          })}
        />
      </TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  );
}
