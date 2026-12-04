import { Button } from '@/ds/components/Button';
import { IconSettingsGear5 } from '@/ds/icons/central/IconSettingsGear5';

/** The button that opens the signal settings panel, without checking the reader may manage signals. */
export function SignalSettingsToggle({ open, onClick }: { open: boolean; onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-md"
      tooltip="Signal settings"
      aria-label="Signal settings"
      aria-controls="trace-signal-settings"
      aria-expanded={open}
      onClick={onClick}
    >
      <IconSettingsGear5 aria-hidden="true" />
    </Button>
  );
}
