import { Checkbox } from '@mastra/playground-ui/components/Checkbox';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { cn } from '@mastra/playground-ui/utils/cn';
import type { ReviewItem } from '@mastra/react/hooks/review';
import type { TagProposal } from '../utils/tag-analysis';
import { ProposalTag } from './proposal-tag';

const PREVIEW_LENGTH = 100;

/** The start of the item's input, or its id when the item is not loaded. */
function previewOf(item: ReviewItem | undefined, itemId: string): string {
  if (!item) return itemId;
  const text = typeof item.input === 'string' ? item.input : (JSON.stringify(item.input) ?? '');
  return text.slice(0, PREVIEW_LENGTH);
}

export interface ReviewProposalRowProps {
  proposal: TagProposal;
  item?: ReviewItem;
  accepted: boolean;
  onAcceptedChange: (accepted: boolean) => void;
  onTagsChange: (tags: string[]) => void;
}

/** One proposal: whether to accept it, the item it tags, its tags (each renamed or removed in place) and its reason. */
export function ReviewProposalRow({
  proposal,
  item,
  accepted,
  onAcceptedChange,
  onTagsChange,
}: ReviewProposalRowProps) {
  return (
    <div className={cn('rounded-lg border p-3', !accepted && 'opacity-50')}>
      <div className="flex items-start gap-2">
        <Checkbox
          checked={accepted}
          onCheckedChange={checked => onAcceptedChange(Boolean(checked))}
          aria-label={`Accept the tags proposed for ${proposal.itemId}`}
        />
        <div className="min-w-0 flex-1">
          <Txt variant="meta" tone="muted" className="block truncate">
            {previewOf(item, proposal.itemId)}
          </Txt>
          <div className="mt-1.5 flex flex-wrap gap-1">
            {proposal.tags.map((tag, tagIndex) => (
              <ProposalTag
                key={`${tag}-${tagIndex}`}
                tag={tag}
                onRename={renamed => onTagsChange(proposal.tags.map((t, i) => (i === tagIndex ? renamed : t)))}
                onRemove={() => onTagsChange(proposal.tags.filter((_, i) => i !== tagIndex))}
              />
            ))}
          </div>
          {proposal.reason && (
            <Txt variant="meta" tone="muted" className="mt-1 block italic">
              {proposal.reason}
            </Txt>
          )}
        </div>
      </div>
    </div>
  );
}
