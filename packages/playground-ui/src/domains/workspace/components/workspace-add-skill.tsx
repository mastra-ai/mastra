import { useState } from 'react';
import type { ReactNode } from 'react';
import { SkillPicker } from './workspace-add-skill-picker';
import type { WorkspaceInstalledSkills, WorkspaceSkillInstallParams } from './workspace-add-skill-picker';
import { Button } from '@/ds/components/Button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/ds/components/Dialog';
import { IconMagicWand } from '@/ds/icons/central/IconMagicWand';

export type { WorkspaceInstalledSkills, WorkspaceSkillInstallParams } from './workspace-add-skill-picker';

/** What a host knows to install skills: the install itself and the skills the workspace already has. */
export interface WorkspaceAddSkillOptions extends WorkspaceInstalledSkills {
  /** Installs the picked skill. The dialog closes when it resolves and stays open when it rejects. */
  onInstall: (params: WorkspaceSkillInstallParams) => Promise<void>;
}

export interface WorkspaceAddSkillProps extends WorkspaceAddSkillOptions {
  /** Shows "Add skill" next to the icon, as in the empty workspace. */
  labeled?: boolean;
  /** Called on every change of the query. Search skills.sh once `searchesSkillsSh(query)`. */
  onQueryChange: (query: string) => void;
  /** The skills to pick from: the popular ones, or the matches while `searching`. Rendered inside the dialog. */
  skills: ReactNode;
  /** The picked skill's SKILL.md, read with `selectedSkill`. Rendered once a skill is picked. */
  preview: ReactNode;
}

/** "Add skill" button and its dialog, to find a skill on skills.sh and install it. */
export function WorkspaceAddSkill({ labeled = false, onInstall, ...pickerProps }: WorkspaceAddSkillProps) {
  const [open, setOpen] = useState(false);
  const [isInstalling, setInstalling] = useState(false);

  const install = async (params: WorkspaceSkillInstallParams) => {
    setInstalling(true);
    try {
      await onInstall(params);
      setOpen(false);
    } catch {
      // The host reports the failure; the dialog stays open to retry.
    } finally {
      setInstalling(false);
    }
  };

  return (
    <>
      {labeled ? (
        <Button icon={<IconMagicWand />} variant="ghost" onClick={() => setOpen(true)}>
          Add skill
        </Button>
      ) : (
        <Button variant="ghost" size="icon-sm" aria-label="Add skill" tooltip="Add skill" onClick={() => setOpen(true)}>
          <IconMagicWand />
        </Button>
      )}
      <Dialog open={open} onOpenChange={setOpen} pending={isInstalling}>
        <DialogContent size="xl" className="h-[80vh]">
          <DialogHeader>
            <DialogTitle>Add Skill</DialogTitle>
            <DialogDescription>Search and install skills from the community registry</DialogDescription>
          </DialogHeader>
          <SkillPicker {...pickerProps} onInstall={params => void install(params)} />
        </DialogContent>
      </Dialog>
    </>
  );
}
