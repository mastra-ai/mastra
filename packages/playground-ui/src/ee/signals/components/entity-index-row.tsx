import type { ThemeLearningEntity } from '@mastra/client-js';
import { entityIndexMetadata } from './entity-index-model';
import { EntityIndexStatus } from './entity-index-status';
import { DataList } from '@/ds/components/DataList';
import type { LinkComponent as LinkComponentType } from '@/ds/types/link-component';

export interface EntityIndexRowProps {
  entity: ThemeLearningEntity;
  href: string;
  LinkComponent: LinkComponentType;
}

export function EntityIndexRow({ entity, href, LinkComponent }: EntityIndexRowProps) {
  const metadata = entityIndexMetadata(entity);
  const isAnalyzing = entity.status === 'collecting';
  const cells = (
    <>
      <DataList.Cell>
        {isAnalyzing ? null : <span className="sr-only">Open agent {entity.entityId}</span>}
        <span
          aria-hidden={isAnalyzing ? undefined : true}
          className="block overflow-clip text-ellipsis whitespace-nowrap"
        >
          {entity.entityId}
        </span>
      </DataList.Cell>
      <DataList.NumberCell>{metadata.traceCount}</DataList.NumberCell>
      <DataList.Cell>{metadata.signalsSet}</DataList.Cell>
      <DataList.Cell interactive>
        <EntityIndexStatus entity={entity} />
      </DataList.Cell>
      <DataList.Cell title={entity.updatedAt}>{metadata.updatedAt}</DataList.Cell>
    </>
  );
  // No signals yet means the detail page has nothing to show, so the row stays static.
  if (isAnalyzing) {
    return <DataList.RowStatic className="min-w-0">{cells}</DataList.RowStatic>;
  }
  return (
    <DataList.RowLink to={href} LinkComponent={LinkComponent} className="min-w-0">
      {cells}
    </DataList.RowLink>
  );
}
