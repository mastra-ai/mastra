import { Notice } from '@mastra/playground-ui/components/Notice';
import { IconEyeOpen } from '@mastra/playground-ui/icons/central/IconEyeOpen';
import { useRoleImpersonation } from '../hooks/use-role-impersonation';

/**
 * Banner shown when an admin is previewing the Studio as another role.
 * This is a UI-only preview — server calls still use real admin permissions.
 */
export function ImpersonationBanner() {
  const { isImpersonating, impersonatedRole, stopImpersonation } = useRoleImpersonation();

  if (!isImpersonating || !impersonatedRole) return null;

  return (
    <Notice
      variant="info"
      icon={<IconEyeOpen />}
      className="mx-3 mb-2"
      action={<Notice.Button onClick={stopImpersonation}>Exit role preview</Notice.Button>}
    >
      <Notice.Message>
        Previewing <span className="font-medium capitalize">{impersonatedRole.name}</span> experience
      </Notice.Message>
    </Notice>
  );
}
