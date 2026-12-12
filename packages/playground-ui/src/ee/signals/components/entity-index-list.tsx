import type { ThemeLearningEntity } from '@mastra/client-js';
import { EntityIndexListFrame } from './entity-index-list-frame';
import { EntityIndexRow } from './entity-index-row';
import { DataList } from '@/ds/components/DataList';
import type { LinkComponent } from '@/ds/types/link-component';

export interface EntityIndexListProps {
  entities: readonly ThemeLearningEntity[];
  hasSearch: boolean;
  getEntityHref: (entity: ThemeLearningEntity) => string;
  LinkComponent: LinkComponent;
}

export function EntityIndexList({ entities, hasSearch, getEntityHref, LinkComponent }: EntityIndexListProps) {
  return (
    <EntityIndexListFrame>
      {entities.length === 0 && hasSearch ? <DataList.NoMatch message="No agents match your search" /> : null}
      {entities.map(entity => (
        <EntityIndexRow
          key={`${entity.entityType}:${entity.entityId}`}
          entity={entity}
          href={getEntityHref(entity)}
          LinkComponent={LinkComponent}
        />
      ))}
    </EntityIndexListFrame>
  );
}
