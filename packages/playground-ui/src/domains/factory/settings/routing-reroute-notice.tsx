import type { IntakeRerouteApplyResponse, IntakeRerouteResponse } from '@mastra/client-js';

import { RerouteNotice as SharedRerouteNotice } from '../index';
import { toast } from '@/ds/components/Toaster';
import { usePendingAction } from '@/hooks/use-pending-action';

/**
 * After rules change, untouched cards (alone in their board's first phase, no session yet) may now belong on another
 * board. Offers to move them to the start of that board.
 */
export function RoutingRerouteNotice({
  preview,
  canEdit,
  boardNames,
  onApply,
}: {
  /** The cards the current rules would now file elsewhere; absent, nothing shows. */
  preview: IntakeRerouteResponse | undefined;
  canEdit: boolean;
  boardNames: ReadonlyMap<string, string>;
  /** Moves the cards; answers with how many moved and how many changed meanwhile. */
  onApply: () => Promise<IntakeRerouteApplyResponse>;
}) {
  const apply = usePendingAction(
    async () => {
      const { moved, skipped } = await onApply();
      const stayed = skipped > 0 ? ` ${skipped} changed meanwhile and stayed.` : '';
      toast.success(`Moved ${moved === 1 ? '1 card' : `${moved} cards`}.${stayed}`);
    },
    { onError: error => toast.error(error instanceof Error ? error.message : 'The cards didn’t move.') },
  );

  const targets = new Set(preview?.moves.map(move => move.toBoard));
  const [only] = targets;
  const where = targets.size === 1 && only ? (boardNames.get(only) ?? only) : 'other boards';

  return (
    <SharedRerouteNotice
      total={preview?.total ?? 0}
      where={where}
      canEdit={canEdit}
      moving={apply.isRunning}
      onMove={() => void apply.run()}
    />
  );
}
