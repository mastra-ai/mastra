import { versionInfoConfig } from './version-info-config';
import type { VersionInfoVariant } from './version-info-config';
import { Badge } from '@/ds/components/Badge';
import { Txt } from '@/ds/components/Txt';

export function CompareVersionInfo({ variant, version }: { variant?: VersionInfoVariant; version?: number }) {
  if (!variant) {
    return (
      <Txt as="span" tone="muted">
        v. {version}
      </Txt>
    );
  }
  const { badgeVariant, icon, tooltip } = versionInfoConfig[variant];
  return (
    <div className="grid grid-cols-[1fr_auto]">
      {version !== undefined && (
        <Txt as="span" tone="muted" className="flex min-w-16 justify-end pr-3">
          v. {version}
        </Txt>
      )}
      <span className="inline-flex" role="img" aria-label={tooltip}>
        <Badge variant={badgeVariant} size="xs" icon={icon} />
      </span>
    </div>
  );
}
