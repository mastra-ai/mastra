import { Badge } from '@mastra/playground-ui/components/Badge';
import { Popover, PopoverContent, PopoverTrigger } from '@mastra/playground-ui/components/Popover';
import { Sidebar } from '@mastra/playground-ui/components/Sidebar';
import type { SidebarState } from '@mastra/playground-ui/components/Sidebar';
import { useLastKnown } from '@mastra/playground-ui/hooks/use-last-known';
import { IconPackage } from '@mastra/playground-ui/icons/central/IconPackage';
import { cn } from '@mastra/playground-ui/utils/cn';
import { useMastraPackages } from '@mastra/react/hooks/configuration';
import { useState } from 'react';
import { usePackageUpdates } from '../hooks/use-package-updates';
import { MastraPackagesPanel } from './mastra-packages-panel';
import { useStudioConfig } from '@/domains/configuration/context/studio-config-state';

const isVersion = (stored: unknown): stored is string | null => stored === null || typeof stored === 'string';

export interface MastraVersionNavLinkProps {
  state?: SidebarState;
}

/**
 * The installed Mastra version as a sidebar row, next to Settings and Resources. An "Update" badge
 * shows when packages are outdated or deprecated; clicking the row opens the package details.
 * Only rendered in `mastra dev`.
 */
export const MastraVersionNavLink = ({ state }: MastraVersionNavLinkProps) => {
  const [open, setOpen] = useState(false);
  const { data } = useMastraPackages();
  const installedPackages = data?.packages ?? [];
  const { outdatedCount, deprecatedCount } = usePackageUpdates(installedPackages);
  const { baseUrl } = useStudioConfig();
  const corePackage = installedPackages.find(pkg => pkg.name === '@mastra/core');
  const loadedVersion = data
    ? data.isDev
      ? (corePackage?.version ?? installedPackages[0]?.version ?? null)
      : null
    : undefined;
  // On reload the row shows the last known version at once, so the footer doesn't move; never seen yet, a skeleton row.
  const version = useLastKnown(`mastra:studio:${baseUrl}:version`, loadedVersion, isVersion);

  if (version === undefined) return <Sidebar.NavSkeletonRow />;
  if (version === null) return null;
  const isCollapsed = state === 'collapsed';
  const needsUpdate = outdatedCount > 0 || deprecatedCount > 0;
  const badgeVariant = deprecatedCount > 0 ? 'destructive' : 'warning';

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Sidebar.NavLink
        state={state}
        isActive={open}
        link={{ name: `Version ${version}`, url: '#' }}
        render={
          <PopoverTrigger render={<button type="button" />}>
            <span className="relative inline-flex">
              <IconPackage />
              {isCollapsed && needsUpdate && (
                <span
                  aria-hidden
                  className={cn(
                    'absolute -top-0.5 -right-0.5 size-1.5 rounded-full',
                    deprecatedCount > 0 ? 'bg-destructive-indicator' : 'bg-warning-indicator',
                  )}
                />
              )}
            </span>
            <Sidebar.NavLabel state={state}>
              <span className="tabular-nums">Version {version}</span>
            </Sidebar.NavLabel>
            {!isCollapsed && needsUpdate && (
              <Badge variant={badgeVariant} emphasis="subtle" size="xs" className="ml-auto">
                Update
              </Badge>
            )}
          </PopoverTrigger>
        }
      />
      <PopoverContent side="right" align="end" sideOffset={6} className="w-auto p-3">
        <MastraPackagesPanel version={version} />
      </PopoverContent>
    </Popover>
  );
};
