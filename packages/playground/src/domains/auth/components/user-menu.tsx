import { Button } from '@mastra/playground-ui/components/Button';
import { Popover, PopoverContent, PopoverTrigger } from '@mastra/playground-ui/components/Popover';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { IconArrowBoxLeft } from '@mastra/playground-ui/icons/central/IconArrowBoxLeft';
import { IconCrossMedium } from '@mastra/playground-ui/icons/central/IconCrossMedium';
import { IconLoadingCircle } from '@mastra/playground-ui/icons/central/IconLoadingCircle';
import { IconSettingsGear5 } from '@mastra/playground-ui/icons/central/IconSettingsGear5';
import { useAuthCapabilities, isAuthenticated } from '@mastra/react/hooks/auth';
import type { AuthenticatedUser, CurrentUser } from '@mastra/react/hooks/auth';
import { useState } from 'react';
import { Link } from 'react-router';
import { useLogout } from '../hooks';
import { useRoleImpersonation } from '../hooks/use-role-impersonation';
import { UserAvatar } from './user-avatar';

export type UserMenuProps = {
  user: AuthenticatedUser | CurrentUser;
};

/**
 * User menu component.
 *
 * Displays user avatar with a dropdown menu containing
 * user info, role preview options for admins, and logout button.
 */
export function UserMenu({ user }: UserMenuProps) {
  const [open, setOpen] = useState(false);
  const { mutate: logout, isPending, error: logoutError } = useLogout();
  const { data: capabilities } = useAuthCapabilities();
  const { isImpersonating, impersonatedRole, startImpersonation, stopImpersonation, isSwitching } =
    useRoleImpersonation();

  if (!user) return null;

  const handleLogout = () => {
    logout(
      { userId: user.id },
      {
        onSuccess: data => {
          if (data.redirectTo) {
            window.location.href = data.redirectTo;
          } else {
            window.location.reload();
          }
        },
      },
    );
  };

  const availableRoles = capabilities && isAuthenticated(capabilities) ? capabilities.availableRoles : undefined;

  const displayName = user.name || user.email || 'User';

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" className="flex items-center gap-2 rounded-md p-1 hover:bg-fill-subtle">
          <UserAvatar user={user} size="sm" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" padding="flush" className="w-64">
        <div className="border-b border-border p-3">
          <div className="flex items-center gap-3">
            <UserAvatar user={user} size="md" />
            <div className="flex flex-col overflow-hidden">
              <Txt variant="subheading" truncate>
                {displayName}
              </Txt>
              {user.email && (
                <Txt variant="caption" tone="muted" truncate>
                  {user.email}
                </Txt>
              )}
            </div>
          </div>
        </div>

        {/* Preview as role section — only for admins with available roles */}
        {availableRoles && availableRoles.length > 0 && (
          <div className="border-b border-border p-2">
            <Txt variant="eyebrow" tone="muted" className="mx-2 my-1">
              Preview as role
            </Txt>
            {availableRoles.map(role => {
              const isActive = isImpersonating && impersonatedRole?.id === role.id;
              return (
                <button
                  key={role.id}
                  type="button"
                  disabled={isSwitching}
                  onClick={() => {
                    if (isActive) {
                      stopImpersonation();
                    } else {
                      void startImpersonation(role);
                    }
                    setOpen(false);
                  }}
                  className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left ${
                    isActive ? 'bg-fill-hover' : 'hover:bg-fill-subtle'
                  } ${isSwitching ? 'cursor-not-allowed opacity-50' : ''}`}
                >
                  {isSwitching && <IconLoadingCircle spin className="size-icon-sm" />}
                  <Txt as="span" variant="body" className="flex-1">
                    {role.name}
                  </Txt>
                  {isActive && <IconCrossMedium tone="muted" className="size-icon-sm" />}
                </button>
              );
            })}
          </div>
        )}

        <div className="flex flex-col gap-1 p-2">
          {logoutError && (
            <Txt variant="caption" role="alert">
              {logoutError.message}
            </Txt>
          )}
          <Button
            render={<Link to="/settings" />}

            variant="ghost"
            align="start"
            className="w-full"
            onClick={() => setOpen(false)}
            icon={<IconSettingsGear5 />}
          >
            Settings
          </Button>
          <Button
            icon={<IconArrowBoxLeft />}
            variant="ghost"
            onClick={() => handleLogout()}
            align="start"
            className="w-full"
            loading={isPending}
          >
            Sign out
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
