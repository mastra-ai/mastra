import { cn } from '@/lib/utils';

export type ColumnsProps = {
  children: React.ReactNode;
  className?: string;
  /**
   * How many columns sit side by side from the `md` breakpoint up; below it they stack. Two columns stand
   * apart by the gap between the sections of a page.
   */
  count?: 1 | 2;
};

const countStyles = {
  1: '',
  2: 'gap-6 md:grid-cols-2',
};

export function Columns({ children, className, count = 1 }: ColumnsProps) {
  return (
    <div className={cn(`grid size-full grid-cols-1 overflow-y-auto`, countStyles[count], className)}>{children}</div>
  );
}
