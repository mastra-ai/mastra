import { Txt } from '@/ds/components/Txt';
import { Icon } from '@/ds/icons/Icon';
import { cn } from '@/utils/cn';

export type SectionHeaderProps = {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  icon?: React.ReactNode;
  className?: string;
};

export function SectionHeader({ title, subtitle, icon, className }: SectionHeaderProps) {
  return (
    <header className={cn('flex w-fit flex-col', className)}>
      <h2 className="flex items-center gap-1.5">
        {icon && (
          <Icon size="lg" tone="success">
            {icon}
          </Icon>
        )}
        <Txt as="span" variant="heading">
          {title}
        </Txt>
      </h2>
      {subtitle && (
        <Txt variant="body" tone="muted">
          {subtitle}
        </Txt>
      )}
    </header>
  );
}

export function SubSectionHeader({ title, icon }: SectionHeaderProps) {
  return (
    <h4 className="flex items-center gap-1.5">
      {icon && (
        <Icon size="xs" tone="muted">
          {icon}
        </Icon>
      )}
      <Txt as="span" variant="eyebrow" tone="faint">
        {title}
      </Txt>
    </h4>
  );
}
