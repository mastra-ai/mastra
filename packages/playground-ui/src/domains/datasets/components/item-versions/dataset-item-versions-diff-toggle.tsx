import { Button } from '@/ds/components/Button';
import { IconChanges } from '@/ds/icons/central/IconChanges';
import { IconColumns3 } from '@/ds/icons/central/IconColumns3';

/** Switches between the side-by-side view and the diff. */
export function DatasetItemVersionsDiffToggle({ isDiffView, onToggle }: { isDiffView: boolean; onToggle: () => void }) {
  return (
    <Button icon={isDiffView ? <IconColumns3 /> : <IconChanges />} variant="ghost" size="sm" onClick={onToggle}>
      {isDiffView ? 'Default view' : 'Diff view'}
    </Button>
  );
}
