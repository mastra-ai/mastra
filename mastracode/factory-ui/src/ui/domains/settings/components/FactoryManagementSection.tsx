import { FactorySettingsHostContext, ManageFactorySection } from '@mastra/playground-ui/domains/factory';
import type { SettingsManagedFactory } from '@mastra/playground-ui/domains/factory';
import { toast } from '@mastra/playground-ui/components/Toaster';
import { useParams } from 'react-router';

import {
  useDeleteFactoryMutation,
  useFactoryQuery,
  useIsRenamingFactory,
  useRenameFactoryMutation,
} from '../../../../hooks/useFactories';

import { EnvironmentSection, EnvironmentSkeleton } from './EnvironmentSection';

function useManagedFactory(factoryId: string | undefined): SettingsManagedFactory {
  const factoryQuery = useFactoryQuery(factoryId);
  const factory = factoryQuery.data;
  const renameMutation = useRenameFactoryMutation(factoryId);
  const renamingInFlight = useIsRenamingFactory(factoryId);
  const deleteMutation = useDeleteFactoryMutation();

  if (!factoryId || (factoryQuery.isSuccess && !factory)) {
    return { status: 'empty', message: 'Select a factory to manage its settings.' };
  }
  if (factoryQuery.isError && !factory) return { status: 'error', message: factoryQuery.error.message };
  if (!factory) return { status: 'pending', skeleton: <EnvironmentSkeleton label="Loading Factory settings" /> };

  const renamingThisFactory = renameMutation.variables?.factoryProjectId === factory.id;
  const deletingThisFactory = deleteMutation.variables === factory.id;

  return {
    status: 'success',
    name: factory.name,
    rename: {
      onRename: async name => {
        await renameMutation.mutateAsync({ factoryProjectId: factory.id, name });
        toast.success('Factory renamed');
      },
      pending: renamingInFlight || (renameMutation.isPending && renamingThisFactory),
      error:
        renameMutation.isError && renamingThisFactory
          ? renameMutation.error instanceof Error
            ? renameMutation.error.message
            : 'Failed to rename Factory'
          : undefined,
    },
    environment: <EnvironmentSection factoryId={factory.id} />,
    remove: {
      onDelete: () => deleteMutation.mutate(factory.id),
      pending: deleteMutation.isPending && deletingThisFactory,
      error:
        deleteMutation.isError && deletingThisFactory
          ? deleteMutation.error instanceof Error
            ? deleteMutation.error.message
            : 'Failed to delete Factory'
          : undefined,
    },
  };
}

function FactoryManagementSectionBody({ factoryId }: { factoryId: string | undefined }) {
  const factory = useManagedFactory(factoryId);
  return (
    <FactorySettingsHostContext.Provider value={{ manage: { factory } }}>
      <ManageFactorySection />
    </FactorySettingsHostContext.Provider>
  );
}

export function FactoryManagementSection() {
  const { factoryId } = useParams<{ factoryId: string }>();
  return <FactoryManagementSectionBody key={factoryId} factoryId={factoryId} />;
}
