import type { DatasetRecord } from '@mastra/client-js';
import { ComputedTag } from '@/domains/observability/components/computed-tag';
import { DataList } from '@/ds/components/DataList';
import { Txt } from '@/ds/components/Txt';

/** The first two tags of a dataset, then how many more it carries. */
export function DatasetsListTagsCell({ tags: rawTags }: { tags: DatasetRecord['tags'] }) {
  const tags = Array.isArray(rawTags) ? rawTags.filter(tag => typeof tag === 'string') : [];

  return (
    <DataList.Cell>
      {tags.length > 0 ? (
        <div className="flex max-w-48 items-center gap-1 overflow-hidden" title={tags.join(', ')}>
          {tags.slice(0, 2).map(tag => (
            <ComputedTag key={tag} value={tag} className="shrink-0" />
          ))}
          {tags.length > 2 && (
            <Txt as="span" variant="meta" tone="faint" className="shrink-0">
              +{tags.length - 2}
            </Txt>
          )}
        </div>
      ) : (
        <span className="text-subtle-foreground">—</span>
      )}
    </DataList.Cell>
  );
}
