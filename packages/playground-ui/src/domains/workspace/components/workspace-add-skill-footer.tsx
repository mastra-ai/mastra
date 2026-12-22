import type { SkillsShSkill } from '@mastra/react/hooks/workspace';
import { skillRepository } from './skills-sh';
import { DialogAction, DialogCancel, DialogFooter } from '@/ds/components/Dialog';
import { Txt } from '@/ds/components/Txt';

export interface InstallFooterProps {
  skill: SkillsShSkill;
  /** The workspace already has the skill. */
  installed: boolean;
  /** The mount holding the installed skill, when the workspace has several. */
  installedAt?: string;
  /** Installs the skill from its `owner/repo`. Unavailable when its source names no repository. */
  onInstall: (repository: string) => void;
}

/** Installs the picked skill, or says the workspace has it already. */
export function InstallFooter({ skill, installed, installedAt, onInstall }: InstallFooterProps) {
  const repository = skillRepository(skill);
  return (
    <DialogFooter>
      {installed && installedAt ? (
        <Txt as="span" variant="caption" tone="muted" className="mr-auto">
          Installed at {installedAt}
        </Txt>
      ) : null}
      <DialogCancel>Cancel</DialogCancel>
      <DialogAction
        onConfirm={() => {
          if (repository) onInstall(`${repository.owner}/${repository.repo}`);
        }}
        disabled={!repository || installed}
        data-testid="install-skill-button"
      >
        {installed ? 'Already installed' : 'Install'}
      </DialogAction>
    </DialogFooter>
  );
}
