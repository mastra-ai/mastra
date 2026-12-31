import type { ReactNode } from 'react';
import { SectionHeader } from '../section-header';

/** One section of the editor's sidebar: a heading over what it edits or shows. */
export function PromptBlockEditSection({
  title,
  subtitle,
  children,
}: {
  title: ReactNode;
  subtitle: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-4 p-4">
      <SectionHeader title={title} subtitle={subtitle} />
      {children}
    </section>
  );
}
