import { defaultModelPack } from '@internal/factory-contract';
import type { ModelPackSet } from '@internal/factory-contract';
import { Txt } from '@mastra/playground-ui/components/Txt';

import { useOrgKeyAdminQuery } from '../../../../../../hooks/use-providers';
import { useScopeModelCatalogQuery } from '../../../../../../hooks/useAvailableModels';
import {
  useFactoryProjectQuery,
  useSetFactoryModelPacksMutation,
} from '../../../../../../hooks/useFactoryDefaultModel';
import { ModelPackListSkeleton } from '@mastra/playground-ui/domains/factory';
import { SharedCredentialNotice } from '../../SharedCredentialNotice';
import { ModelPackList } from './ModelPackList';
import { useLastKnownPackCount } from './useLastKnownPackCount';

/** A refused write, worded for the pack list: a 403 means the viewer is not an organization admin. */
function packWriteFailure(error: unknown): unknown {
  if (error instanceof Error && 'status' in error && error.status === 403) {
    return new Error('Only organization admins can change Factory model packs');
  }
  return error;
}

/** A read that hasn't answered and hasn't failed yet. */
function stillLoading(query: { isPending: boolean; failureCount: number }) {
  return query.isPending && query.failureCount === 0;
}

export function FactoryModelPacks({ factoryId }: { factoryId: string }) {
  const projectQuery = useFactoryProjectQuery(factoryId);
  const isAdminQuery = useOrgKeyAdminQuery();
  const catalogQuery = useScopeModelCatalogQuery('org');
  const { mutateAsync: savePacks } = useSetFactoryModelPacksMutation(factoryId);
  const packs = useLastKnownPackCount(
    { scope: 'org', factoryId },
    projectQuery.data && (projectQuery.data.modelPacks?.length ?? 0),
  );

  // A failed refresh keeps the cached packs and any edit open in them; the routing section reports it once.
  if (!projectQuery.data && projectQuery.error) {
    return (
      <Txt as="p" variant="caption" className="text-destructive-foreground" role="alert">
        {projectQuery.error.message}
      </Txt>
    );
  }
  // The catalog names the start model and each pack's models, and admin access decides the actions: the list waits
  // for both, so it settles once. A read that failed once stops holding it: the list shows without it while it retries.
  if (!projectQuery.data || stillLoading(catalogQuery) || stillLoading(isAdminQuery)) {
    return (
      <ModelPackListSkeleton label="Loading Factory model packs" packs={packs} readOnly={isAdminQuery.data === false} />
    );
  }

  const packSet: ModelPackSet = {
    modelPacks: projectQuery.data.modelPacks ?? [],
    defaultModelPackId: projectQuery.data.defaultModelPackId ?? null,
  };

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ModelPackList
        label="Factory model packs"
        packSet={packSet}
        models={catalogQuery.data?.models}
        startModelId={catalogQuery.data?.fallbackModelId}
        readOnly={isAdminQuery.data === false}
        onSave={next =>
          savePacks(next).catch((error: unknown) => {
            throw packWriteFailure(error);
          })
        }
      />
      <SharedCredentialNotice modelId={defaultModelPack(packSet)?.models[0]?.modelId} />
    </div>
  );
}
