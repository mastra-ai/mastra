import { useSessionHost } from '../../context/SessionHostContext';
import { useChatModelCatalog } from '../../context/useChatModelCatalog';

/** Whether the picker's list is narrowed to the organization's credentials, leaving out personal ones. */
export function useOrganizationScopedFactory(): boolean {
  const { viewer } = useSessionHost().data;
  const modelScope = useChatModelCatalog()?.modelScope;
  return viewer?.authEnabled === true && modelScope === 'factory';
}
