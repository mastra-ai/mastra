import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { focusRing, transitions } from '@/ds/primitives/transitions';
import { useLinkComponent } from '@/lib/framework';
import { cn } from '@/utils/cn';

export function CompareVersionsLinkCell({
  href,
  tooltip,
  className,
  children,
}: {
  href: string;
  tooltip?: string;
  className?: string;
  children: React.ReactNode;
}) {
  const { Link } = useLinkComponent();
  const link = (
    <Link
      href={href}
      className={cn(
        'flex w-full items-center justify-center gap-4 rounded-lg px-3 py-2 text-left hover:bg-fill-subtle',
        transitions.colors,
        focusRing,
        className,
      )}
    >
      {children}
    </Link>
  );

  if (tooltip === undefined) return link;

  return (
    <Tooltip>
      <TooltipTrigger render={link} />
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  );
}
