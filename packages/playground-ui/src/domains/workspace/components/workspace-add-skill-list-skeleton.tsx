import { SkillListFrame } from './workspace-add-skill-list-frame';
import { Spinner } from '@/ds/components/Spinner';

/** Holds the list's place while the host loads the popular skills or searches skills.sh. */
export function WorkspaceAddSkillListSkeleton() {
  return (
    <SkillListFrame>
      <div className="flex items-center justify-center py-6">
        <Spinner tone="muted" />
      </div>
    </SkillListFrame>
  );
}
