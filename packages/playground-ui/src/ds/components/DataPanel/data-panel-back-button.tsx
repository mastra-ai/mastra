import { Button } from '@/ds/components/Button';
import { IconArrowLeft } from '@/ds/icons/central/IconArrowLeft';

export interface DataPanelBackButtonProps {
  onClick: () => void;
  /** Accessible name and tooltip, naming where it goes, e.g. "Back to trace". */
  label: string;
}

/** Returns to the view this panel was opened from. Goes first in the header, before the heading. To dismiss the panel, use `DataPanel.CloseButton`. */
export function DataPanelBackButton({ onClick, label }: DataPanelBackButtonProps) {
  return (
    <Button size="icon-sm" variant="ghost" onClick={onClick} aria-label={label} tooltip={label} className="shrink-0">
      <IconArrowLeft />
    </Button>
  );
}
