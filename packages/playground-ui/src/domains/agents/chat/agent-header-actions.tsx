import type { ReactNode } from 'react';
import { Button } from '@/ds/components/Button';
import { CopyIcon, CopyTooltip, copyLabels } from '@/ds/components/CopyButton';
import { IconChainLink3 } from '@/ds/icons/central/IconChainLink3';
import { IconPencil } from '@/ds/icons/central/IconPencil';
import type { CopyStatus } from '@/hooks/use-copy-to-clipboard';
import { useLinkComponent } from '@/lib/framework';

/** Studio's Edit / Share / Config header controls, with host-owned actions. */
export function AgentHeaderActions({
  editHref,
  onShare,
  shareStatus,
  isShareCopied,
  shareCopyLabel = 'session URL',
  shareLabel,
  shareTooltip,
  configToggle,
}: {
  editHref?: string;
  onShare?: () => void;
  /** What the copy `onShare` made did. */
  shareStatus?: CopyStatus;
  /** @deprecated Use `shareStatus`, which also says a copy that failed. */
  isShareCopied?: boolean;
  /** What `onShare` copies: "Copy session URL", then "Session URL copied". */
  shareCopyLabel?: string;
  /** @deprecated Use `shareCopyLabel`. */
  shareLabel?: string;
  /** @deprecated Use `shareCopyLabel`. */
  shareTooltip?: string;
  configToggle?: ReactNode;
}) {
  const { Link } = useLinkComponent();
  const copyStatus = shareStatus ?? (isShareCopied ? 'copied' : 'idle');
  return (
    <>
      {editHref && (
        <Button variant="ghost" size="sm" render={<Link href={editHref} />} icon={<IconPencil />}>
          Edit
        </Button>
      )}
      {onShare && (
        <CopyTooltip status={copyStatus} label={shareCopyLabel} tooltip={shareTooltip}>
          <Button
            variant="ghost"
            size="icon-sm"
            type="button"
            aria-label={shareLabel ?? copyLabels(shareCopyLabel).idle}
            onClick={onShare}
            data-testid="agent-entity-header-share"
          >
            <CopyIcon status={copyStatus} icon={<IconChainLink3 />} />
          </Button>
        </CopyTooltip>
      )}
      {configToggle}
    </>
  );
}
