import { useState } from 'react';
import { ComputedTag } from '@/domains/observability';
import { Combobox } from '@/ds/components/Combobox';
import type { ComboboxOption } from '@/ds/components/Combobox';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { usePendingAction } from '@/hooks/use-pending-action';
import { toast } from '@/utils/toast';

const CREATE_TAG_VALUE = '__create_tag__';

export interface DatasetTagsEditorProps {
  /** The dataset's tags. */
  tags: string[];
  /** Every tag known across datasets, offered by the picker (`getAllDatasetTags`). */
  knownTags: string[];
  /** Saves the dataset's new tags; the editor stays disabled until it settles. */
  onTagsChange: (tags: string[]) => Promise<void>;
}

function TagBadges({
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

/**
 * Inline tag editor for a dataset: current tags as removable badges plus an "Add tag" combobox listing every
 * known tag (applied ones are checked), with a first-row `Create "<input>"` option for new ones. Every change
 * is saved right away; removal is via the badge only.
 */
export function DatasetTagsEditor({ tags, knownTags, onTagsChange }: DatasetTagsEditorProps) {
  const [search, setSearch] = useState('');
  const saving = usePendingAction(onTagsChange, { onError: () => toast.error('Failed to update tags') });

  const existing = knownTags.map(tag => ({
    label: tag,
    value: tag,
    end: tags.includes(tag) ? <IconCheckmark2Medium data-testid="tag-applied" className="size-icon-sm" /> : undefined,
  }));
  const trimmed = search.trim();
  const canCreate = trimmed.length > 0 && !knownTags.includes(trimmed) && !tags.includes(trimmed);
  const options: ComboboxOption[] = canCreate
    ? [{ label: `Create "${trimmed}"`, value: CREATE_TAG_VALUE }, ...existing]
    : existing;

  const handleAdd = (value: string) => {
    const tag = value === CREATE_TAG_VALUE ? trimmed : value;
    if (!tag || tags.includes(tag)) return;
    void saving.run([...tags, tag]);
  };

  return (
    <div data-testid="dataset-tags-editor" className="flex flex-wrap items-center gap-2">
      <TagBadges
        tags={tags}
        disabled={saving.isRunning}
        onRemove={tag => void saving.run(tags.filter(current => current !== tag))}
      />
      <Combobox
        options={options}
        value={undefined}
        onValueChange={handleAdd}
        onInputValueChange={setSearch}
        placeholder="Add tag"
        searchPlaceholder="Search or create tag"
        emptyText="Type to create a tag"
        variant="ghost"
        size="sm"
        className="w-auto min-w-0"
        disabled={saving.isRunning}
      />
    </div>
  );
}

/** The tag editor while the host loads the known tags: the dataset's tags, with the picker disabled. */
export function DatasetTagsEditorSkeleton({ tags }: Pick<DatasetTagsEditorProps, 'tags'>) {
  return (
    <div data-testid="dataset-tags-editor" className="flex flex-wrap items-center gap-2">
      <TagBadges tags={tags} />
      <Combobox
        options={[]}
        value={undefined}
        placeholder="Add tag"
        variant="ghost"
        size="sm"
        className="w-auto min-w-0"
        disabled
      />
    </div>
  );
}
