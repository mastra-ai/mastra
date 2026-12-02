import {
  Dialog,
  DialogAction,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@mastra/playground-ui/components/Dialog';
import { usePendingAction } from '@mastra/playground-ui/hooks/use-pending-action';
import type { ReviewItem } from '@mastra/react/hooks/review';
import { useState } from 'react';
import { failureToast } from '../utils/failure-toast';
import { mergeTags } from '../utils/review-tags';
import type { TagProposal } from '../utils/tag-analysis';
import { ReviewProposalRow } from './review-proposal-row';

type Retag = Array<{ item: ReviewItem; tags: string[] }>;

interface ProposalDraft extends TagProposal {
  accepted: boolean;
}

/** The accepted proposals as tag changes: each item keeps its tags and gains the proposed ones. */
function toRetag(drafts: ProposalDraft[], items: ReviewItem[]): Retag {
  const byId = new Map(items.map(item => [item.id, item]));
  return drafts.flatMap(draft => {
    const item = byId.get(draft.itemId);
    if (!draft.accepted || !item) return [];
    return [{ item, tags: mergeTags(item, draft.tags) }];
  });
}

interface ProposalsFormProps {
  proposals: TagProposal[];
  items: ReviewItem[];
  onAccept: (retag: Retag) => void;
}

/** Mounts with the dialog content, so every analysis starts from its own proposals, all accepted. */
function ProposalsForm({ proposals, items, onAccept }: ProposalsFormProps) {
  const [drafts, setDrafts] = useState<ProposalDraft[]>(() =>
    proposals.map(proposal => ({ ...proposal, accepted: true })),
  );
  const acceptedCount = drafts.filter(draft => draft.accepted).length;
  const update = (index: number, change: Partial<ProposalDraft>) =>
    setDrafts(current => current.map((draft, i) => (i === index ? { ...draft, ...change } : draft)));

  return (
    <>
      <DialogHeader>
        <DialogTitle>Review Proposed Tags</DialogTitle>
        <DialogDescription>
          {acceptedCount} of {drafts.length} proposals selected
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        {drafts.map((draft, index) => (
          <ReviewProposalRow
            key={draft.itemId}
            proposal={draft}
            item={items.find(item => item.id === draft.itemId)}
            accepted={draft.accepted}
            onAcceptedChange={accepted => update(index, { accepted })}
            onTagsChange={tags => update(index, { tags })}
          />
        ))}
      </DialogBody>
      <DialogFooter>
        <DialogCancel>Cancel</DialogCancel>
        <DialogAction onConfirm={() => onAccept(toRetag(drafts, items))} disabled={acceptedCount === 0}>
          Accept {acceptedCount} proposals
        </DialogAction>
      </DialogFooter>
    </>
  );
}

export interface ReviewProposalsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  proposals: TagProposal[];
  /** The queued items: each proposal shows its item's input, and accepted tags join the item's own. */
  items: ReviewItem[];
  /** Saves the accepted tags; the dialog holds still until they are saved, then closes. */
  onAccept: (retag: Retag) => Promise<unknown>;
}

/** The tags a model proposed for the analyzed items, to accept, edit or drop before they are saved. */
export function ReviewProposalsDialog({ open, onOpenChange, proposals, items, onAccept }: ReviewProposalsDialogProps) {
  const accepting = usePendingAction(
    async (retag: Retag) => {
      await onAccept(retag);
      onOpenChange(false);
    },
    { onError: failureToast('Failed to save the proposed tags') },
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange} pending={accepting.isRunning}>
      <DialogContent size="lg">
        <ProposalsForm proposals={proposals} items={items} onAccept={retag => void accepting.run(retag)} />
      </DialogContent>
    </Dialog>
  );
}
