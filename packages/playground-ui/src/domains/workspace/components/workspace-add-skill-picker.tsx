import type { SkillsShSkill } from '@mastra/react/hooks/workspace';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { installedSkillId, searchesSkillsSh } from './skills-sh';
import { WorkspaceAddSkillContext } from './workspace-add-skill-context';
import { InstallFooter } from './workspace-add-skill-footer';
import { MountSelect } from './workspace-add-skill-mount-select';
import { PreviewPane } from './workspace-add-skill-preview-pane';
import type { WritableMount } from './writable-mount';
import { mountHolding } from './writable-mount';
import { DialogBody } from '@/ds/components/Dialog';
import { SearchInput } from '@/ds/components/SearchInput';
import { Txt } from '@/ds/components/Txt';

export interface WorkspaceSkillInstallParams {
  /** `owner/repo` on GitHub. */
  repository: string;
  skillName: string;
  /** The mount to install to, when the workspace has several writable ones. */
  mount?: string;
}

/** What the workspace already has, to tell which skills are installed and where. */
export interface WorkspaceInstalledSkills {
  /** `owner/repo/skillName` of each skill installed from skills.sh: only that source and skill show as installed. */
  installedSkillIds?: string[];
  /** Names of installed skills without a known source: any skill of that name shows as installed. */
  installedSkillNames?: string[];
  /** Mounts skills can be installed to. With more than one, the user picks one. */
  writableMounts?: WritableMount[];
  /** Where each installed skill lives, by name, to say which mount holds it. */
  installedSkillPaths?: Record<string, string>;
}

export interface SkillPickerProps extends WorkspaceInstalledSkills {
  onQueryChange: (query: string) => void;
  onInstall: (params: WorkspaceSkillInstallParams) => void;
  skills: ReactNode;
  preview: ReactNode;
}

/** Search, list, preview and install target of the Add skill dialog. Starts over each time the dialog opens. */
export function SkillPicker({
  onQueryChange,
  onInstall,
  skills,
  preview,
  installedSkillIds = [],
  installedSkillNames = [],
  writableMounts = [],
  installedSkillPaths = {},
}: SkillPickerProps) {
  const [query, setQuery] = useState('');
  const [selectedSkill, setSelectedSkill] = useState<SkillsShSkill>();
  const [selectedMount, setSelectedMount] = useState<string>();

  const searching = searchesSkillsSh(query);
  const isInstalled = (skill: SkillsShSkill) => {
    const id = installedSkillId(skill);
    return (id !== undefined && installedSkillIds.includes(id)) || installedSkillNames.includes(skill.name);
  };
  const picksMount = writableMounts.length > 1;
  // With several mounts, the footer says which one holds an installed skill.
  const installedAt = (skill: SkillsShSkill) => {
    const path = picksMount ? installedSkillPaths[skill.name] : undefined;
    return path ? mountHolding(writableMounts, path)?.path : undefined;
  };
  const installMount = writableMounts.some(mount => mount.path === selectedMount)
    ? selectedMount
    : writableMounts[0]?.path;

  return (
    <WorkspaceAddSkillContext value={{ selectedSkill, selectSkill: setSelectedSkill, searching, isInstalled }}>
      <DialogBody layout="fill">
        <SearchInput
          label="Search skills"
          placeholder="Search skills"
          value={query}
          onValueChange={value => {
            setQuery(value);
            onQueryChange(value);
          }}
        />
        <div className="flex min-h-0 flex-1 gap-4">
          <div className="flex min-h-0 w-1/2 flex-col">
            <Txt as="p" variant="eyebrow" tone="muted" className="mb-2">
              {searching ? 'Search Results' : 'Popular Skills'}
            </Txt>
            {skills}
          </div>
          <div className="flex min-h-0 w-1/2 flex-col">
            <Txt as="p" variant="eyebrow" tone="muted" className="mb-2">
              Preview
            </Txt>
            <div className="flex flex-1 flex-col overflow-hidden rounded-lg border border-border">
              <PreviewPane preview={preview} />
            </div>
          </div>
        </div>
        {selectedSkill && picksMount ? (
          <MountSelect mounts={writableMounts} value={installMount} onValueChange={setSelectedMount} />
        ) : null}
      </DialogBody>
      {selectedSkill ? (
        <InstallFooter
          skill={selectedSkill}
          installed={isInstalled(selectedSkill)}
          installedAt={installedAt(selectedSkill)}
          onInstall={repository =>
            onInstall({ repository, skillName: selectedSkill.name, mount: picksMount ? installMount : undefined })
          }
        />
      ) : null}
    </WorkspaceAddSkillContext>
  );
}
