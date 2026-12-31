import type { ReactNode } from 'react';

/** Renders the host's view for the open section. Hosts list only the sections they support. */
export function SettingsSections<Id extends string>({
  active,
  sections,
}: {
  active: Id;
  sections: Partial<Record<Id, ReactNode>>;
}) {
  return <>{sections[active] ?? null}</>;
}
