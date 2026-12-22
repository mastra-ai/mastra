import { Metadata } from '@/ds/components/Metadata';
import { Txt } from '@/ds/components/Txt';

export interface WorkspaceAsideTitleProps {
  /** Total files, shown as `N Files`. Omit to show a plain `Files`. */
  fileCount?: number;
  /** Total skills, shown as `N Skills` next to the files. Omit to leave it out. */
  skillCount?: number;
}

const countLabel = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

export function WorkspaceAsideTitle({ fileCount, skillCount }: WorkspaceAsideTitleProps) {
  return (
    <Txt as="span" variant="label" tone="muted" className="block min-w-0">
      <Metadata singleLine>
        <Metadata.Item>{fileCount === undefined ? 'Files' : countLabel(fileCount, 'File')}</Metadata.Item>
        {skillCount === undefined ? null : <Metadata.Item>{countLabel(skillCount, 'Skill')}</Metadata.Item>}
      </Metadata>
    </Txt>
  );
}
