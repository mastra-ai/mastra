import { ComposerHeaderContent, ComposerHeaderRow } from '@/ds/components/Composer';
import { statusDotClass } from '@/ds/components/StatusIndicators';
import { IconOffline } from '@/ds/icons/central/IconOffline';

export function ComposerConnectionNotice({ notice }: { notice: 'reconnecting' | 'error' }) {
  return notice === 'error' ? (
    <ComposerHeaderRow tone="destructive" role="status" aria-live="polite" aria-atomic="true">
      <IconOffline aria-hidden="true" />
      <ComposerHeaderContent>Connection lost. Check the server and reload to reconnect.</ComposerHeaderContent>
    </ComposerHeaderRow>
  ) : (
    <ComposerHeaderRow role="status" aria-live="polite" aria-atomic="true">
      <span aria-hidden="true" className={statusDotClass({ tone: 'progress' })} />
      <ComposerHeaderContent>Reconnecting…</ComposerHeaderContent>
    </ComposerHeaderRow>
  );
}
