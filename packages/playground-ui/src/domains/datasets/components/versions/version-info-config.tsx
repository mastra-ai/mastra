import { IconMathEquals } from '@/ds/icons/central/IconMathEquals';
import { IconPencil } from '@/ds/icons/central/IconPencil';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';

export type VersionInfoVariant = keyof typeof versionInfoConfig;

/** How a version marks an item: added, changed, or the same as in the other version. */
export const versionInfoConfig = {
  added: {
    badgeVariant: 'info' as const,
    borderColor: 'border-info-edge',
    icon: <IconPlusMedium />,
    tooltip: 'Added in this version',
  },
  changed: {
    badgeVariant: 'warning' as const,
    borderColor: 'border-warning-edge',
    icon: <IconPencil />,
    tooltip: 'Changed in this version',
  },
  same: {
    badgeVariant: 'success' as const,
    borderColor: 'border-success-edge',
    icon: <IconMathEquals />,
    tooltip: 'Same in both versions',
  },
};
