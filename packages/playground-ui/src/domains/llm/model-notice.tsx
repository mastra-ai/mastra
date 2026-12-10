import type { ComponentProps, ReactNode } from 'react';
import { InlineCode } from '@/ds/components/InlineCode';
import { Txt } from '@/ds/components/Txt';
import { IconExclamationTriangle } from '@/ds/icons/central/IconExclamationTriangle';
import { cn } from '@/utils/cn';

/**
 * A warning line about the picked model, e.g. under a chat composer or inside the model picker. Wrap ids and variables
 * in `InlineCode`, which takes the line's color. `action` follows the text, e.g. a link to fix it.
 */
export function ModelNotice({
  children,
  action,
  className,
  ...props
}: ComponentProps<'div'> & { children: ReactNode; action?: ReactNode }) {
  return (
    <div className={cn('flex max-w-full min-w-0 items-start gap-1 text-warning-foreground', className)} {...props}>
      <IconExclamationTriangle aria-hidden className="mt-0.5 size-icon-xs shrink-0" />
      <Txt as="span" variant="caption" wrap="anywhere" className="min-w-0">
        {children}
        {action ? <> {action}</> : null}
      </Txt>
    </div>
  );
}

/** The provider's key isn't set: `envVar` may list several, as the provider registry does. */
export function MissingProviderKeyNotice({ envVar }: { envVar: string | string[] }) {
  return (
    <ModelNotice>
      Set <InlineCode>{Array.isArray(envVar) ? envVar.join(', ') : envVar}</InlineCode> to use this provider
    </ModelNotice>
  );
}
