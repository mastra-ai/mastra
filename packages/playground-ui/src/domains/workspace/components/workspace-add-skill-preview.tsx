import { MarkdownRenderer } from '@/ds/components/MarkdownRenderer';
import { ScrollArea } from '@/ds/components/ScrollArea';

export interface WorkspaceAddSkillPreviewProps {
  /** The picked skill's SKILL.md. */
  content: string;
}

export function WorkspaceAddSkillPreview({ content }: WorkspaceAddSkillPreviewProps) {
  return (
    <ScrollArea className="flex-1">
      <div className="p-4">
        <MarkdownRenderer hardWrapped>{content}</MarkdownRenderer>
      </div>
    </ScrollArea>
  );
}
