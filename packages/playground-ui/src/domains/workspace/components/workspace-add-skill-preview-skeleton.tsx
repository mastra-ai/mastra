import { Spinner } from '@/ds/components/Spinner';

/** Holds the preview's place while the host reads the picked skill's SKILL.md. */
export function WorkspaceAddSkillPreviewSkeleton() {
  return (
    <div className="flex flex-1 items-center justify-center">
      <Spinner tone="muted" />
    </div>
  );
}
