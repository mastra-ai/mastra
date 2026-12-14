import { DatasetTagBadges } from './dataset-tag-badges';
import type { DatasetTagsEditorProps } from './dataset-tags-editor';
import { Combobox } from '@/ds/components/Combobox';

/** The tag editor while the host loads the known tags: the dataset's tags, with the picker disabled. */
export function DatasetTagsEditorSkeleton({ tags }: Pick<DatasetTagsEditorProps, 'tags'>) {
  return (
    <div data-testid="dataset-tags-editor" className="flex flex-wrap items-center gap-2">
      <DatasetTagBadges tags={tags} />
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
