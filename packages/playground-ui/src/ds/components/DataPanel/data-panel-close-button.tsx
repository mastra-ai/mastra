import { Button } from '@/ds/components/Button';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';

export interface DataPanelCloseButtonProps {
  onClick: () => void;
  tooltip?: string;
  /** Accessible name, e.g. "Close trace". */
  label?: string;
}

/** Closes the panel. Goes last in `DataPanel.HeaderActions`, at the right end of the header. */
export function DataPanelCloseButton({
  onClick,
  tooltip = 'Close panel',
  label = 'Close panel',
}: DataPanelCloseButtonProps) {
  return (
    <Button size="icon-sm" variant="ghost" onClick={onClick} aria-label={label} tooltip={tooltip} className="shrink-0">
      <IconCrossMedium />
    </Button>
  );
}
