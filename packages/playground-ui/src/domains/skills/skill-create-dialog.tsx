import { SkillEditor } from './skill-editor';
import { NEW_SKILL, useSkillEdits } from './use-skill-edits';
import type { SavedSkill, SkillDraft } from './use-skill-edits';
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from '@/ds/components/Dialog';

export interface SkillEditorDialogSkill extends SavedSkill {
  name: string;
}

export interface SkillEditorDialogProps {
  /** The skill to edit. Omit to create one. */
  skill?: SkillEditorDialogSkill;
  pending: boolean;
  error?: string;
  /** Save bar text, e.g. who the change applies to. */
  status: string;
  onClose: () => void;
  onCreate: (draft: SkillDraft) => void;
  onSave: (sent: SavedSkill) => void;
  onResetError?: () => void;
  /** The skill's own file paths, such as `examples/table.md`: typing `@` in the instructions suggests them. */
  files?: readonly string[];
}

/** Factory's skill editor in a dialog, for hosts that edit skills without leaving the page. */
export function SkillEditorDialog({ skill, pending, onClose, ...props }: SkillEditorDialogProps) {
  return (
    <Dialog open pending={pending} onOpenChange={open => !open && onClose()}>
      <DialogContent size="xl">
        <DialogHeader className="pt-6">
          <DialogTitle>{skill ? skill.name : 'New skill'}</DialogTitle>
        </DialogHeader>
        <DialogBody className="px-5 pb-5">
          {skill ? (
            <EditBody skill={skill} pending={pending} {...props} />
          ) : (
            <CreateBody pending={pending} {...props} />
          )}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

type BodyProps = Omit<SkillEditorDialogProps, 'skill' | 'onClose'>;

function CreateBody({ pending, error, status, onCreate, onResetError, files }: BodyProps) {
  const edits = useSkillEdits(NEW_SKILL);
  return (
    <SkillEditor
      edits={edits}
      status={status}
      saving={pending}
      error={error}
      onCreate={onCreate}
      onDiscard={onResetError}
      files={files}
    />
  );
}

function EditBody({
  skill,
  pending,
  error,
  status,
  onSave,
  onResetError,
  files,
}: BodyProps & { skill: SkillEditorDialogSkill }) {
  const edits = useSkillEdits(skill, { pending });
  return (
    <SkillEditor
      edits={edits}
      status={status}
      saving={pending}
      error={error}
      onSave={onSave}
      onDiscard={onResetError}
      files={files}
    />
  );
}
