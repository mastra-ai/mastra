import { Txt } from '@mastra/playground-ui/components/Txt';
import { Icon } from '@mastra/playground-ui/icons/Icon';
import { cn } from '@mastra/playground-ui/utils/cn';

export type SectionHeaderProps = {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  icon?: React.ReactNode;
  className?: string;
};

export function SectionHeader({ title, subtitle, icon, className }: SectionHeaderProps) {
  return (
    <header className={cn('flex w-fit flex-col', className)}>
      <div className="flex items-center gap-1.5">
        {icon && (
          <Icon size="lg" tone="success">
            {icon}
          </Icon>
        )}
        <Txt as="h2" variant="heading">
          {title}
        </Txt>
      </div>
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
    <div className="flex items-center gap-1.5">
      {icon && (
        <Icon size="xs" tone="faint">
          {icon}
        </Icon>
      )}
      <Txt as="h4" variant="eyebrow" tone="faint">
        {title}
      </Txt>
    </div>
  );
}
