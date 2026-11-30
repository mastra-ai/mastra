import { SkillEditorFields } from './skill-editor-fields';
import { SkillSaveBar } from './skill-save-bar';
import type { NewSkillDraft, NewSkillDraftState } from './use-new-skill-draft';
import { Button } from '@/ds/components/Button';
import { Notice } from '@/ds/components/Notice';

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

export interface NewSkillEditorProps {
  state: NewSkillDraftState;
  /** Save bar text once the draft can be created, e.g. who gets the skill. */
  status: string;
  creating: boolean;
  error?: string;
  onCreate: (draft: NewSkillDraft) => void;
  /** Called after the draft is cleared, so the host can reset its mutation. */
  onDiscard?: () => void;
}

/** Factory's new-skill form: inline fields and a save bar once anything is typed. */
export function NewSkillEditor({ state, status, creating, error, onCreate, onDiscard }: NewSkillEditorProps) {
  const { draft, setDraft, changed, reset } = state;
  const problem = createProblem(draft.name, draft.description);

  return (
    <div className="flex flex-col gap-8">
      <div inert={creating}>
        <SkillEditorFields
          name={{
            value: draft.name,
            onChange: value => setDraft(current => ({ ...current, name: value.trim() })),
            problem: nameProblem(draft.name),
            autoFocus: true,
          }}
          description={draft.description}
          onDescriptionChange={description => setDraft(current => ({ ...current, description }))}
          instructions={draft.instructions}
          onInstructionsChange={instructions => setDraft(current => ({ ...current, instructions }))}
        />
      </div>

      {changed && (
        <SkillSaveBar
          status={problem ?? status}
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
              reset();
              onDiscard?.();
            }}
            disabled={creating}
          >
            Discard
          </Button>
          <Button
            size="sm"
            variant="primary"
            onClick={() => onCreate(draft)}
            disabled={problem !== undefined}
            loading={creating}
          >
            Create
          </Button>
        </SkillSaveBar>
      )}
    </div>
  );
}
