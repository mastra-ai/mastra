import { EmptyState } from '@/ds/components/EmptyState';
import type { EmptyStateProps } from '@/ds/components/EmptyState';
import { EmptyStateArt } from '@/ds/components/EmptyStateArt';
import { IconLock } from '@/ds/icons/central/IconLock';

export type PermissionDeniedProps = {
  resource: string;
  variant?: EmptyStateProps['variant'];
};

/** A full page or tab (`fill`) gets the drawing beside the text; a panel (`inline`) a small lock. */
export function PermissionDenied({ resource, variant }: PermissionDeniedProps) {
  const fill = variant === 'fill';
  return (
    <EmptyState
      variant={variant}
      layout={fill ? 'split' : 'stacked'}
      iconSlot={fill ? <EmptyStateArt name="locked" /> : <IconLock />}
      titleSlot="Permission Denied"
      descriptionSlot={`You don't have permission to access ${resource}. Contact your administrator for access.`}
    />
  );
}
