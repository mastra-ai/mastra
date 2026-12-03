import { SkeletonText } from '@mastra/playground-ui/components/Skeleton';
const DESCRIPTION_LINES = ['w-full', 'w-2/3'];
const INSTRUCTION_LINES = ['w-full', 'w-11/12', 'w-full', 'w-3/4'];

export function SkillEditorSkeleton() {
  return (
    <div role="status" aria-label="Loading skill" className="flex flex-col gap-8">
      <div className="flex flex-col">
        {DESCRIPTION_LINES.map(width => (
          <SkeletonText key={width} line="text-body" className={width} />
        ))}
      </div>
      <div className="flex flex-col">
        {INSTRUCTION_LINES.map((width, index) => (
          <SkeletonText key={index} line="text-body leading-6" className={width} />
        ))}
      </div>
    </div>
  );
}
