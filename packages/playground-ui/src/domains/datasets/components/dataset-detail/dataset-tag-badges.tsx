import { ComputedTag } from '@/domains/observability';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';

export function DatasetTagBadges({
  tags,
  onRemove,
  disabled,
}: {
  tags: string[];
  onRemove?: (tag: string) => void;
  disabled?: boolean;
}) {
  return tags.map(tag => (
    <ComputedTag key={tag} value={tag} size="md" className="gap-1 pr-1">
      {tag}
      {onRemove && (
        <button
          type="button"
          aria-label={`Remove tag ${tag}`}
          disabled={disabled}
          onClick={() => onRemove(tag)}
          className="cursor-pointer rounded-sm hover:opacity-70 disabled:opacity-50"
        >
          <IconCrossMedium className="size-icon-xs" />
        </button>
      )}
    </ComputedTag>
  ));
}
