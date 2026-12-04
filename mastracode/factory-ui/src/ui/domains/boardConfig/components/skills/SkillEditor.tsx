import { Button } from '@mastra/playground-ui/components/Button';
import { Notice } from '@mastra/playground-ui/components/Notice';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useMemo, useRef, useState } from 'react';

import type { FactorySkillInfo } from '../../../../../api/types';
import { useFactorySkillEditMutation } from '../../../../../hooks/useFactorySkills';
import { useLeaveGuard } from '../../hooks/useLeaveGuard';
import { DiscardChangesDialog } from '../DiscardChangesDialog';
import { SkillFiles } from './SkillFiles';
import {
  readOnlyFileProblem,
  sameSkillFiles,
  skillFileList,
  skillFileRecord,
  skillFilesProblem,
} from './skillFileDraft';
import type { SkillFile } from './skillFileDraft';
import { composeSkillMarkdown } from './skillMarkdown';
import { SkillBadges } from '@mastra/playground-ui/domains/factory';
import { SkillEditor as SharedSkillEditor } from '@mastra/playground-ui/domains/skills/skill-editor';
import { useSkillEdits } from '@mastra/playground-ui/domains/skills/use-skill-edits';
import type { SavedSkill } from '@mastra/playground-ui/domains/skills/use-skill-edits';

export function SkillEditor({
  factoryId,
  skill,
  canEdit,
  onDeleted,
}: {
  factoryId: string;
  skill: FactorySkillInfo;
  canEdit: boolean;
  onDeleted: () => void;
}) {
  const save = useFactorySkillEditMutation(factoryId);
  const remove = useFactorySkillEditMutation(factoryId);
  const pending = save.isPending || remove.isPending;
  const edits = useSkillEdits({ description: skill.description, instructions: skill.content }, { pending });
  const savedFiles = useMemo(() => skillFileList(skill.files), [skill.files]);
  const [editedFiles, setEditedFiles] = useState<SkillFile[]>();
  const files = editedFiles ?? savedFiles;
  // Files are only sent when changed, so an edit of an app skill keeps following the original's files until then.
  const filesChanged = !sameSkillFiles(files, savedFiles);
  // Saving changed files of an app skill gives this Factory its own copy of them.
  const copiesFiles = filesChanged && skill.origin !== 'project' && !skill.ownFiles;
  // Like the text fields: files edited back to the saved ones stop being a draft, unless a save is in flight.
  const setFiles = (next: SkillFile[]) =>
    setEditedFiles(!pending && sameSkillFiles(next, savedFiles) ? undefined : next);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const changed = canEdit && (edits.changed || filesChanged);
  const { blocker, leave } = useLeaveGuard(changed);
  const revertable = canEdit && Boolean(skill.edited);
  const deletable = canEdit && skill.origin === 'project';

  const submit = (sent: SavedSkill) => {
    const sentFiles = files;
    save.mutate(
      {
        name: skill.name,
        content: composeSkillMarkdown({
          name: skill.name,
          description: sent.description,
          frontmatter: skill.frontmatter,
          instructions: sent.instructions,
        }),
        ...(!sameSkillFiles(sentFiles, savedFiles) ? { files: skillFileRecord(sentFiles) } : {}),
      },
      {
        onSuccess: () => {
          edits.keepEditsMadeSince(sent)();
          // Keeps files edited while the save ran.
          setEditedFiles(current => (current === sentFiles ? undefined : current));
        },
      },
    );
  };
  const revert = () =>
    remove.mutate(
      { name: skill.name, content: null },
      { onSuccess: edits.keepEditsMadeSince({ description: edits.description, instructions: edits.instructions }) },
    );
  const deleteSkill = () => remove.mutate({ name: skill.name, content: null }, { onSuccess: () => leave(onDeleted) });
  const keep = () => {
    setConfirmingDelete(false);
    deleteButton.current?.focus();
  };

  return (
    <>
      <SharedSkillEditor
        edits={edits}
        readOnly={!canEdit}
        status={
          copiesFiles
            ? "Saving keeps this Factory's own copy of the skill's files. Changes to the original's files won't show up until you revert."
            : 'Unsaved changes for this Factory. Running sessions keep the version they started with.'
        }
        saving={save.isPending}
        busy={remove.isPending}
        error={save.error?.message}
        onSave={submit}
        onDiscard={() => {
          setEditedFiles(undefined);
          save.reset();
        }}
        dirty={filesChanged}
        problem={
          filesChanged
            ? (skillFilesProblem(files) ?? readOnlyFileProblem(files, Object.keys(skill.readOnlyFiles ?? {})))
            : undefined
        }
        notices={
          <>
            <div className="flex min-h-8 flex-wrap items-center gap-2 empty:hidden">
              <SkillBadges skill={skill} />
              {(!canEdit || revertable || deletable) && (
                <div className="ml-auto flex items-center gap-1">
                  {!canEdit && (
                    <Txt variant="caption" tone="muted">
                      Only organization admins can edit skills.
                    </Txt>
                  )}
                  {revertable && (
                    <Button size="sm" variant="ghost" onClick={revert} disabled={pending} loading={remove.isPending}>
                      Revert to original
                    </Button>
                  )}
                  {deletable && (
                    <Button
                      ref={deleteButton}
                      size="sm"
                      variant="ghost"
                      onClick={() => setConfirmingDelete(true)}
                      disabled={pending}
                    >
                      Delete
                    </Button>
                  )}
                </div>
              )}
            </div>
            {confirmingDelete && (
              <Notice
                variant="warning"
                title={`Delete ${skill.name}?`}
                actionPlacement="end"
                action={
                  <>
                    <Button size="sm" onClick={keep} disabled={pending} autoFocus>
                      Keep
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      onClick={deleteSkill}
                      disabled={pending}
                      loading={remove.isPending}
                    >
                      Delete skill
                    </Button>
                  </>
                }
              >
                <Notice.Message>
                  Cards entering a phase that runs it won't start until the phase gets another skill.
                </Notice.Message>
              </Notice>
            )}
            {remove.error && (
              <Notice variant="destructive" role="alert">
                <Notice.Message>{remove.error.message}</Notice.Message>
              </Notice>
            )}
            {skill.error && (
              <Notice variant="destructive" role="alert">
                <Notice.Message>Agents cannot load this skill: {skill.error}</Notice.Message>
              </Notice>
            )}
            {skill.edited && skill.originalChanged && (
              <Notice variant="info" role="note">
                <Notice.Message>
                  The original changed since this was edited. Revert to use the new original.
                </Notice.Message>
              </Notice>
            )}
            {skill.ownFiles && (
              <Notice variant="info" role="note">
                <Notice.Message>
                  This Factory uses its own copy of the skill's files, so changes to the original's files won't show up.
                  Revert to use the original's files again.
                </Notice.Message>
              </Notice>
            )}
          </>
        }
      >
        <SkillFiles files={files} readOnlyFiles={skill.readOnlyFiles} readOnly={!canEdit} onChange={setFiles} />
      </SharedSkillEditor>

      <DiscardChangesDialog
        blocker={blocker}
        title={`Discard changes to ${skill.name}?`}
        description="Your unsaved changes to this skill will be lost."
      />
    </>
  );
}
