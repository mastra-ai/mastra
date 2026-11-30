import type { ReactNode } from 'react';

import { SkillEditorFields } from './skill-editor-fields';
import { SkillSaveBar } from './skill-save-bar';
import type { SkillEditsState, SavedSkill } from './use-skill-edits';
import { Button } from '@/ds/components/Button';
import { Notice } from '@/ds/components/Notice';

export interface SkillEditorProps {
  edits: SkillEditsState;
  readOnly?: boolean;
  /** Save bar text while there are unsaved changes. */
  status: string;
  saving: boolean;
  /** Disables Save and Discard, e.g. while the host deletes the skill. */
  busy?: boolean;
  error?: string;
  onSave: (sent: SavedSkill) => void;
  /** Called after the edits are dropped, so the host can reset its mutation. */
  onDiscard?: () => void;
  /** Badges, actions and notices drawn between the description and the instructions. */
  notices?: ReactNode;
}

/** Factory's skill editor: inline description and instructions, and a save bar once they change. */
export function SkillEditor({
  edits,
  readOnly = false,
  status,
  saving,
  busy = false,
  error,
  onSave,
  onDiscard,
  notices,
}: SkillEditorProps) {
  const disabled = saving || busy;
  return (
    <div className="flex flex-col gap-8">
      <SkillEditorFields
        readOnly={readOnly}
        description={edits.description}
        descriptionRequired
        onDescriptionChange={edits.setDescription}
        instructions={edits.instructions}
        onInstructionsChange={edits.setInstructions}
        notices={notices}
      />

      {!readOnly && edits.changed && (
        <SkillSaveBar
          status={status}
          notices={
            error && (
              <Notice variant="destructive" role="alert">
                <Notice.Message>{error}</Notice.Message>
              </Notice>
            )
          }
        >
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              edits.discard();
              onDiscard?.();
            }}
            disabled={disabled}
          >
            Discard
          </Button>
          <Button
            size="sm"
            variant="primary"
            onClick={() => onSave({ description: edits.description, instructions: edits.instructions })}
            disabled={disabled}
            loading={saving}
          >
            Save
          </Button>
        </SkillSaveBar>
      )}
    </div>
  );
}
