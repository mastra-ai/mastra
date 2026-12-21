import type { ReactNode } from 'react';
import { useWorkspaceAddSkillContext } from './workspace-add-skill-context';
import { SkillHeader } from './workspace-add-skill-header';
import { EmptyState } from '@/ds/components/EmptyState';
import { IconPackage } from '@/ds/icons/central/IconPackage';

/** The picked skill and the host's preview of it; asks for a skill until one is picked. */
export function PreviewPane({ preview }: { preview: ReactNode }) {
  const { selectedSkill } = useWorkspaceAddSkillContext();
  if (!selectedSkill) {
    return <EmptyState variant="fill" iconSlot={<IconPackage />} titleSlot="Select a skill to preview" />;
  }
  return (
    <>
      <SkillHeader skill={selectedSkill} />
      {preview}
    </>
  );
}
