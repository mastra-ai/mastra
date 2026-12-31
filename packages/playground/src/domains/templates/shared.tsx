import { cn } from '@mastra/playground-ui/utils/cn';

type ContainerProps = { children: React.ReactNode; className?: string };

export function Container({ children, className }: ContainerProps) {
  return (
    <div
      className={cn('transition-height mt-12 rounded-lg border border-border p-4 lg:min-h-[25rem] lg:px-12', className)}
    >
      {children}
    </div>
  );
}
