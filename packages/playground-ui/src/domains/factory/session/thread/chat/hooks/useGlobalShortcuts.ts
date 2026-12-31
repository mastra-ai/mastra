import { useGlobalSearchControls } from '../../search/hooks/useGlobalSearchControls';
import { useSessionHost } from '../context/SessionHostContext';
import { useChatSessionActions } from '../context/useChatSessionActions';
import { useChatTranscript } from '../context/useChatTranscript';
import { useOverlays } from '../overlays';
import { useKeydown } from '@/lib/keyboard/use-keydown';

export function useGlobalShortcuts() {
  const overlays = useOverlays();
  const { factoryProjectId: factoryId } = useSessionHost();
  const { busy } = useChatTranscript();
  const { closeSearch } = useGlobalSearchControls();
  const { abort } = useChatSessionActions();

  function escapeAction() {
    if (!factoryId) return undefined;
    if (overlays.isOpen('search')) return closeSearch;
    if (overlays.isOpen('shortcuts')) return () => overlays.close('shortcuts');
    if (overlays.isOpen('sidebar')) return () => overlays.close('sidebar');
    // A refused abort leaves the run going, and the transcript still shows it busy.
    if (busy) return () => void abort().catch(() => undefined);
    return undefined;
  }
  const onEscape = escapeAction();

  useKeydown({ '?': () => overlays.toggle('shortcuts') }, { shouldHandle: () => !overlays.isOpen('search') });
  useKeydown({ Escape: () => onEscape?.() }, { enabled: onEscape !== undefined, insideFields: true });
}
