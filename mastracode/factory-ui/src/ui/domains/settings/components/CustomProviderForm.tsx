import { CustomProviderForm as SharedCustomProviderForm } from '@mastra/playground-ui/domains/factory';
import type { CustomProviderFormProps } from '@mastra/playground-ui/domains/factory';

import { useCustomProviderActions } from '../../../../hooks/use-custom-providers';

/** The shared custom endpoint form, testing and saving through Factory's server. */
export function CustomProviderForm(props: Omit<CustomProviderFormProps, 'actions'>) {
  const actions = useCustomProviderActions();
  return <SharedCustomProviderForm {...props} actions={actions} />;
}
