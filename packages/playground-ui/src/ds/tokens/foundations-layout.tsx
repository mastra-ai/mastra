import type { ReactNode } from 'react';
import { Txt } from '../components/Txt/Txt';
import { cn } from '@/lib/utils';

interface FoundationPageProps {
  eyebrow: string;
  title: string;
  description: string;
  aside?: ReactNode;
  note?: string;
  noteAside?: string;
  children: ReactNode;
}

export const FoundationPage = ({
  eyebrow,
  title,
  description,
  aside,
  note,
  noteAside,
  children,
}: FoundationPageProps) => (
  <div className="max-w-320 bg-background px-6 sm:px-8">
    {/* Same columns and gap as FoundationSection, so the title lines up with every section's content. */}
    <header
      className={cn(
        'grid gap-4 border-y border-border py-6 sm:py-8 lg:gap-6',
        aside ? 'lg:grid-cols-[9rem_minmax(0,1fr)_auto]' : 'lg:grid-cols-[9rem_minmax(0,1fr)]',
      )}
    >
      <Txt variant="meta" font="mono" tone="muted" className="uppercase">
        {eyebrow}
      </Txt>
      <div className="flex max-w-180 flex-col gap-2">
        <Txt as="h1" variant="title">
          {title}
        </Txt>
        <Txt variant="body" tone="muted">
          {description}
        </Txt>
      </div>
      {aside}
    </header>

    {children}

    {(note || noteAside) && (
      <footer className="flex flex-col gap-1 py-6 sm:flex-row sm:items-baseline sm:justify-between sm:gap-8">
        {note && <Txt variant="caption">{note}</Txt>}
        {noteAside && (
          <Txt variant="caption" tone="muted">
            {noteAside}
          </Txt>
        )}
      </footer>
    )}
  </div>
);

interface FoundationSectionProps {
  label: string;
  description: string;
  surface?: 'canvas' | 'sidebar';
  children: ReactNode;
}

export const FoundationSection = ({ label, description, surface = 'canvas', children }: FoundationSectionProps) => (
  <section
    className={cn('border-b border-border py-8', surface === 'sidebar' && '-mx-6 bg-sidebar px-6 sm:-mx-8 sm:px-8')}
  >
    <div className="flex flex-col gap-4 lg:grid lg:grid-cols-[9rem_minmax(0,1fr)] lg:gap-6">
      <div className="flex flex-col gap-1">
        <Txt as="h2" variant="subheading">
          {label}
        </Txt>
        <Txt variant="caption" tone="muted">
          {description}
        </Txt>
      </div>
      <div className="flex min-w-0 flex-col gap-6">{children}</div>
    </div>
  </section>
);

export const SpecimenGroup = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="flex min-w-0 flex-col gap-3">
    <Txt variant="column" tone="muted" className="uppercase">
      {label}
    </Txt>
    {children}
  </div>
);

export const Specimen = ({ name, note, children }: { name: string; note?: string; children: ReactNode }) => (
  <div className="flex min-w-0 flex-col gap-2">
    {children}
    <div className="flex min-w-0 flex-col gap-0.5">
      <Txt variant="meta" font="mono" tone="muted" className="break-all" title={name}>
        {name}
      </Txt>
      {note && (
        <Txt variant="meta" tone="faint" className="truncate" title={note}>
          {note}
        </Txt>
      )}
    </div>
  </div>
);
