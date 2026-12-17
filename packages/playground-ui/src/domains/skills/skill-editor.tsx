import { useState } from 'react';
import type { ReactNode } from 'react';

import { SkillEditorFields } from './skill-editor-fields';
import type { ParsedSkill } from './skill-markdown';
import { SkillSaveBar } from './skill-save-bar';
import { SkillUpload } from './skill-upload';
import type { SavedSkill, SkillDraft, SkillEditsState } from './use-skill-edits';
import { Button } from '@/ds/components/Button';
import { Notice } from '@/ds/components/Notice';
import { SegmentedControl, SegmentedControlItem } from '@/ds/components/SegmentedControl';

const SKILL_FOLDER_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SKILL_NAME_LENGTH = 64;

function nameProblem(name: string): string | undefined {
  if (name === '' || (SKILL_FOLDER_NAME_RE.test(name) && name.length <= MAX_SKILL_NAME_LENGTH)) return undefined;
  return `Use up to ${MAX_SKILL_NAME_LENGTH} lowercase letters, digits, and single hyphens, such as release-notes.`;
}

function createProblem(name: string, description: string): string | undefined {
  if (name === '') return 'Name the skill to create it.';
  if (nameProblem(name)) return 'Fix the name to create it.';
  if (description.trim() === '') return 'Add a description to create it.';
  return undefined;
}

type SkillSource = 'write' | 'upload';

interface SkillEditorBaseProps {
  /** From `useSkillEdits(saved)`, or `useSkillEdits(NEW_SKILL)` with `onCreate`. */
  edits: SkillEditsState;
  readOnly?: boolean;
  /** Save bar text while there are unsaved changes, e.g. who gets the skill. */
  status: string;
  saving: boolean;
  /** Disables Save and Discard, e.g. while the host deletes the skill. */
  busy?: boolean;
  error?: string;
  /** Called after the edits are dropped, so the host can reset its mutation. */
  onDiscard?: () => void;
  /** Badges, actions and notices drawn between the description and the instructions. */
  notices?: ReactNode;
  /** The skill's own file paths, such as `examples/table.md`: typing `@` in the instructions suggests them. */
  files?: readonly string[];
  /** Unsaved changes the host tracks itself, such as fields drawn as `children`. */
  dirty?: boolean;
  /** Why the changes can't be saved yet. Shown in the save bar, and Save stays disabled. */
  problem?: string;
  /** Host-owned fields drawn after the instructions. */
  children?: ReactNode;
}

export type SkillEditorProps = SkillEditorBaseProps &
  (
    | { onSave: (sent: SavedSkill) => void; onCreate?: never }
    /** Creates a new skill: the name is editable, a SKILL.md can fill the fields, and the save bar says Create. */
    | { onCreate: (draft: SkillDraft) => void; onSave?: never }
  );

/** Factory's skill editor for saved and new skills: inline fields, and a save bar once they change. */
export function SkillEditor({
  edits,
  readOnly = false,
  status,
  saving,
  busy = false,
  error,
  onSave,
  onCreate,
  onDiscard,
  notices,
  files,
  dirty = false,
  problem,
  children,
}: SkillEditorProps) {
  const [source, setSource] = useState<SkillSource>('write');
  const creating = onCreate !== undefined && !readOnly;
  const disabled = saving || busy;
  const blocker = (creating ? createProblem(edits.name, edits.description) : undefined) ?? problem;

  const fields = (
    <SkillEditorFields
      name={
        creating
          ? {
              value: edits.name,
              onChange: value => edits.setName(value.trim()),
              problem: nameProblem(edits.name),
              autoFocus: true,
            }
          : undefined
      }
      readOnly={readOnly}
      description={edits.description}
      descriptionRequired={!creating}
      onDescriptionChange={edits.setDescription}
      instructions={edits.instructions}
      onInstructionsChange={edits.setInstructions}
      notices={notices}
      files={files}
    />
  );

  return (
    <div className="flex flex-col gap-8">
      {creating ? (
        <NewSkillSource
          source={source}
          onSourceChange={setSource}
          saving={saving}
          onUpload={skill => {
            edits.setName(skill.name.trim());
            edits.setDescription(skill.description);
            edits.setInstructions(skill.instructions);
            setSource('write');
          }}
        >
          {fields}
        </NewSkillSource>
      ) : (
        fields
      )}

      {children}

      {!readOnly && (edits.changed || dirty) && (
        <SkillSaveBar
          status={blocker ?? status}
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
          {creating ? (
            <Button
              size="sm"
              variant="primary"
              onClick={() =>
                onCreate?.({ name: edits.name, description: edits.description, instructions: edits.instructions })
              }
              disabled={blocker !== undefined || source === 'upload'}
              loading={saving}
            >
              Create
            </Button>
          ) : (
            <Button
              size="sm"
              variant="primary"
              onClick={() => onSave?.({ description: edits.description, instructions: edits.instructions })}
              disabled={disabled || blocker !== undefined}
              loading={saving}
            >
              Save
            </Button>
          )}
        </SkillSaveBar>
      )}
    </div>
  );
}

/** Write or Upload for a new skill: the fields, or a SKILL.md dropzone that fills them. */
function NewSkillSource({
  source,
  onSourceChange,
  saving,
  onUpload,
  children,
}: {
  source: SkillSource;
  onSourceChange: (source: SkillSource) => void;
  saving: boolean;
  onUpload: (skill: ParsedSkill) => void;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-6">
      <SegmentedControl aria-label="Start from" className="self-start" value={source} onValueChange={onSourceChange}>
        <SegmentedControlItem value="write">Write</SegmentedControlItem>
        <SegmentedControlItem value="upload">Upload</SegmentedControlItem>
      </SegmentedControl>
      {source === 'upload' ? <SkillUpload onLoad={onUpload} /> : <div inert={saving}>{children}</div>}
    </div>
  );
}
