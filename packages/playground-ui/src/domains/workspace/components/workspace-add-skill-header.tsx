import type { SkillsShSkill } from '@mastra/react/hooks/workspace';
import { skillRepository } from './skills-sh';
import { Txt } from '@/ds/components/Txt';
import { IconArrowInbox } from '@/ds/icons/central/IconArrowInbox';
import { IconSquareArrowTopRight } from '@/ds/icons/central/IconSquareArrowTopRight';
import { GithubIcon } from '@/ds/icons/GithubIcon';
import { SkillIcon } from '@/ds/icons/SkillIcon';
import { controlStateColorTransition } from '@/ds/primitives/transitions';
import { quietTextHover } from '@/ds/primitives/typography';
import { cn } from '@/lib/utils';

/** The picked skill above its preview: name, source, installs and a link to its repository. */
export function SkillHeader({ skill }: { skill: SkillsShSkill }) {
  const repository = skillRepository(skill);

  return (
    <div className="border-b border-border bg-card p-4">
      <div className="flex items-start gap-3">
        <div className="rounded-lg bg-muted p-2">
          <SkillIcon tone="muted" className="size-icon-lg" />
        </div>
        <div className="min-w-0 flex-1">
          <Txt as="h3" variant="subheading" tone="ink" truncate>
            {skill.name}
          </Txt>
          <div className="mt-1 flex items-center gap-3 text-muted-foreground">
            <span className="flex items-center gap-1">
              <GithubIcon className="size-icon-xs" />
              <Txt as="span" variant="caption" className="block">
                {skill.topSource}
              </Txt>
            </span>
            <span className="flex items-center gap-1">
              <IconArrowInbox className="size-icon-xs" />
              <Txt as="span" variant="caption" className="block">
                {skill.installs.toLocaleString()} installs
              </Txt>
            </span>
          </div>
        </div>
        {repository && (
          <a
            href={`https://github.com/${repository.owner}/${repository.repo}`}
            target="_blank"
            rel="noopener noreferrer"
            className={cn(quietTextHover, controlStateColorTransition)}
            title="View on GitHub"
          >
            <IconSquareArrowTopRight className="size-icon-md" />
          </a>
        )}
      </div>
    </div>
  );
}
