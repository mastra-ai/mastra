import { skillsShUrl } from './skills-sh';
import { useWorkspaceAddSkillContext } from './workspace-add-skill-context';
import { EmptyState } from '@/ds/components/EmptyState';
import { Txt } from '@/ds/components/Txt';
import { IconPackage } from '@/ds/icons/central/IconPackage';
import { IconSquareArrowTopRight } from '@/ds/icons/central/IconSquareArrowTopRight';

/** The picked skill's SKILL.md could not be read: points to its page on skills.sh instead. */
export function WorkspaceAddSkillPreviewUnavailable() {
  const { selectedSkill } = useWorkspaceAddSkillContext();
  const url = selectedSkill ? skillsShUrl(selectedSkill) : undefined;

  return (
    <EmptyState
      className="flex-1"
      iconSlot={<IconPackage />}
      titleSlot="Preview unavailable"
      actionSlot={
        url && (
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1 text-info-indicator hover:underline"
          >
            <Txt as="span" variant="caption" className="block">
              View on skills.sh{' '}
            </Txt>
            <IconSquareArrowTopRight className="size-icon-xs" />
          </a>
        )
      }
    />
  );
}
