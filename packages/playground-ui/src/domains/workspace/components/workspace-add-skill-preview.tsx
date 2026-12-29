import { WorkspaceMarkdownPreview } from './workspace-markdown-preview';
import { ScrollArea } from '@/ds/components/ScrollArea';

export interface WorkspaceAddSkillPreviewProps {
  /** The picked skill's SKILL.md. */
  content: string;
}

export function WorkspaceAddSkillPreview({ content }: WorkspaceAddSkillPreviewProps) {
  return (
    <ScrollArea className="flex-1">
      <WorkspaceMarkdownPreview content={content} />
    </ScrollArea>
  );
}
