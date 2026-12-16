import type { PromptBlockVersionResponse } from '@mastra/client-js';
import { Badge } from '@/ds/components/Badge';
import { Combobox } from '@/ds/components/Combobox';
import type { ComboboxPickerProps } from '@/ds/components/Combobox';
import { formatDate } from '@/utils/date-format';

/** How the version menu's trigger looks; shared by the menu and its loading and error states. */
export type PromptBlockVersionTriggerProps = Pick<ComboboxPickerProps, 'className' | 'variant'>;

export interface PromptBlockVersionComboboxProps extends PromptBlockVersionTriggerProps {
  /** The block's versions, newest first. */
  versions: PromptBlockVersionResponse[];
  /** The picked version's id; empty for the latest. */
  value?: string;
  onValueChange?: (value: string) => void;
  disabled?: boolean;
  /** The published version, marked as such; newer versions are marked as drafts. */
  activeVersionId?: string;
}

interface VersionBadgeProps {
  version: PromptBlockVersionResponse;
  activeVersionNumber?: number;
  activeVersionId?: string;
}

function VersionBadge({ version, activeVersionNumber, activeVersionId }: VersionBadgeProps) {
  if (version.id === activeVersionId) return <Badge variant="success">Published</Badge>;
  if (activeVersionNumber !== undefined && version.versionNumber > activeVersionNumber) {
    return <Badge variant="info">Draft</Badge>;
  }
  return null;
}

export function PromptBlockVersionCombobox({
  versions,
  value,
  onValueChange,
  className,
  disabled = false,
  variant,
  activeVersionId,
}: PromptBlockVersionComboboxProps) {
  const activeVersionNumber = versions.find(version => version.id === activeVersionId)?.versionNumber;

  const options = [
    { label: 'Latest', value: '' },
    ...versions.map(version => ({
      label: `v${version.versionNumber}`,
      value: version.id,
      description: formatDate(version.createdAt, 'date-time') ?? '',
      end: (
        <VersionBadge version={version} activeVersionNumber={activeVersionNumber} activeVersionId={activeVersionId} />
      ),
    })),
  ];

  return (
    <Combobox
      aria-label="Version"
      options={options}
      value={value}
      onValueChange={onValueChange}
      placeholder="Versions"
      searchPlaceholder="Search versions"
      emptyText="No versions found."
      className={className}
      disabled={disabled}
      variant={variant}
    />
  );
}
