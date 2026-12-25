import { PanelEdgeIcon } from './panel-edge-icon';
import { panelIconButtonClass } from './panel-icon-button';
import { Kbd } from '@/ds/components/Kbd';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { Icon } from '@/ds/icons';
import { cn } from '@/lib/utils';

export interface PanelToggleButtonProps {
  /** Edge of the page the panel sits on; the tooltip opens away from it. */
  side: 'left' | 'right';
  /** Accessible name and tooltip text. */
  label: string;
  /** Key shown in the tooltip when the host binds one. */
  shortcut?: string;
  onClick: () => void;
  className?: string;
}

/** Ghost button that hides or shows a side panel, shared by the panel's own hide control and its collapsed expand hint. */
export const PanelToggleButton = ({ side, label, shortcut, onClick, className }: PanelToggleButtonProps) => (
  <Tooltip>
    <TooltipTrigger
      render={<button type="button" />}
      aria-label={label}
      onClick={onClick}
      className={cn(panelIconButtonClass, className)}
    >
      <Icon>
        <PanelEdgeIcon side={side} />
      </Icon>
    </TooltipTrigger>
    <TooltipContent side={side === 'left' ? 'right' : 'left'}>
      <span className="inline-flex items-center gap-1.5">
        {label}
        {shortcut && <Kbd size="xs">{shortcut}</Kbd>}
      </span>
    </TooltipContent>
  </Tooltip>
);
