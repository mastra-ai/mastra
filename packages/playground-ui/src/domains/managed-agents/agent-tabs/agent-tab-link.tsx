import type { ReactNode } from 'react';
import { buttonVariants } from '@/ds/components/Button/Button';
import { Txt } from '@/ds/components/Txt';
import { Icon } from '@/ds/icons/Icon';
import { useLinkComponent } from '@/lib/framework';
import { cn } from '@/lib/utils';

export function AgentTabLink({
  href,
  active,
  icon,
  label,
  toggle,
}: {
  href: string;
  active: boolean;
  icon: ReactNode;
  label: string;
  /** On the active tab, turns it into a button that opens and closes a panel the tab owns. */
  toggle?: { open: boolean; onOpenChange: (open: boolean) => void };
}) {
  const { Link } = useLinkComponent();
  const className = cn(
    buttonVariants({ variant: 'ghost', size: 'md' }),
    'shrink-0 gap-1.5',
    active && 'bg-fill text-foreground',
  );
  const content = (
    <>
      <Icon size="xs">{icon}</Icon>
      <Txt as="span" variant="caption" className="text-inherit">
        {label}
      </Txt>
    </>
  );
  if (active && toggle) {
    return (
      <button
        type="button"
        aria-current="page"
        aria-expanded={toggle.open}
        className={className}
        onClick={() => toggle.onOpenChange(!toggle.open)}
      >
        {content}
      </button>
    );
  }
  return (
    <Link href={href} aria-current={active ? 'page' : undefined} className={className}>
      {content}
    </Link>
  );
}
