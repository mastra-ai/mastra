import { FactorySettingsHostContext, ManageFactorySection } from '@mastra/playground-ui/domains/factory';
import type { SettingsManagedFactory } from '@mastra/playground-ui/domains/factory';
import { useParams } from 'react-router';

import { useDeleteFactoryMutation, useFactoryQuery } from '../../../../hooks/useFactories';

import { EnvironmentSection, EnvironmentSkeleton } from './EnvironmentSection';

function useManagedFactory(): SettingsManagedFactory {
  const { factoryId } = useParams<{ factoryId: string }>();
  const factoryQuery = useFactoryQuery(factoryId);
  const factory = factoryQuery.data;
  const deleteMutation = useDeleteFactoryMutation();

  if (!factoryId || (factoryQuery.isSuccess && !factory)) {
    return { status: 'empty', message: 'Select a factory to manage its settings.' };
  }
  if (factoryQuery.isError && !factory) return { status: 'error', message: factoryQuery.error.message };
  if (!factory) return { status: 'pending', skeleton: <EnvironmentSkeleton label="Loading Factory settings" /> };

  return {
    status: 'success',
    name: factory.name,
    environment: <EnvironmentSection factoryId={factory.id} />,
    remove: {
      onDelete: () => deleteMutation.mutate(factory.id),
      pending: deleteMutation.isPending,
      error: deleteMutation.isError
        ? deleteMutation.error instanceof Error
          ? deleteMutation.error.message
          : 'Failed to delete Factory'
        : undefined,
    },
  };
}

export function FactoryManagementSection() {
  const factory = useManagedFactory();
  return (
    <FactorySettingsHostContext.Provider value={{ manage: { factory } }}>
      <ManageFactorySection />
    </FactorySettingsHostContext.Provider>
  );
}
