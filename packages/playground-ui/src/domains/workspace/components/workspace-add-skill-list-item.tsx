import type { SkillsShSkill } from '@mastra/react/hooks/workspace';
import { skillKey } from './skills-sh';
import { useWorkspaceAddSkillContext } from './workspace-add-skill-context';
import { Badge } from '@/ds/components/Badge';
import { Txt } from '@/ds/components/Txt';
import { IconArrowInbox } from '@/ds/icons/central/IconArrowInbox';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { cn } from '@/lib/utils';

/** One skill of the list; clicking it picks it. */
export function SkillListItem({ skill }: { skill: SkillsShSkill }) {
  const { selectedSkill, selectSkill, isInstalled } = useWorkspaceAddSkillContext();
  const selected = selectedSkill !== undefined && skillKey(selectedSkill) === skillKey(skill);

  return (
    <button
      onClick={() => selectSkill(skill)}
      className={cn(
        'w-full rounded-md px-3 py-2 text-left',
        'hover:bg-fill-subtle',
        selected && 'border border-border-strong bg-fill-hover',
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <Txt as="span" variant="subheading" tone="ink" truncate>
              {skill.name}
            </Txt>
            {isInstalled(skill) && (
              <Badge variant="info" emphasis="subtle" size="sm" icon={<IconCheckmark2Medium />}>
                Installed
              </Badge>
            )}
          </div>
          <Txt as="p" variant="caption" tone="muted" truncate>
            {skill.topSource}
          </Txt>
        </div>
        <div className="flex shrink-0 items-center gap-1 text-muted-foreground">
          <IconArrowInbox className="size-icon-xs" />
          <Txt as="span" variant="caption">
            {skill.installs.toLocaleString()}
          </Txt>
        </div>
      </div>
    </button>
  );
}
