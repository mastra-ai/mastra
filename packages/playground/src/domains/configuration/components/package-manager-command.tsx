import { CopyButton } from '@mastra/playground-ui/components/CopyButton';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { cn } from '@mastra/playground-ui/utils/cn';
import { useState } from 'react';

const PACKAGE_MANAGERS = ['pnpm', 'npm', 'yarn', 'bun'] as const;
export type PackageManager = (typeof PACKAGE_MANAGERS)[number];

export interface PackageManagerCommandProps {
  label: string;
  command: (packageManager: PackageManager) => string;
}

/** A copyable command with a tab per package manager. */
export function PackageManagerCommand({ label, command: commandFor }: PackageManagerCommandProps) {
  const [packageManager, setPackageManager] = useState<PackageManager>('pnpm');
  const command = commandFor(packageManager);

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        <Txt as="span" variant="caption" tone="muted">
          {label}
        </Txt>
        <div className="flex gap-0.5">
          {PACKAGE_MANAGERS.map(name => (
            <button
              key={name}
              type="button"
              aria-pressed={packageManager === name}
              onClick={() => setPackageManager(name)}
              className={cn(
                'rounded-md px-1.5 py-0.5 text-meta text-muted-foreground hover:text-foreground',
                packageManager === name && 'bg-fill text-foreground',
              )}
            >
              {name}
            </button>
          ))}
        </div>
      </div>
      <div className="flex items-center gap-1 rounded-lg border border-border bg-fill-subtle py-1 pr-1 pl-2.5">
        <Txt as="span" variant="meta" font="mono" className="min-w-0 flex-1 truncate" title={command}>
          {command}
        </Txt>
        <CopyButton content={command} tooltip="Copy command" variant="ghost" size="icon-sm" showToast={false} />
      </div>
    </div>
  );
}
