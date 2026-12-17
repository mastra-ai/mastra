import { SkillEditor as SharedSkillEditor } from '@mastra/playground-ui/domains/skills/skill-editor';
import { NEW_SKILL, useSkillEdits } from '@mastra/playground-ui/domains/skills/use-skill-edits';

import { useFactorySkillCreateMutation } from '../../../../../hooks/useFactorySkills';
import { useLeaveGuard } from '../../hooks/useLeaveGuard';
import { DiscardChangesDialog } from '../DiscardChangesDialog';
import { composeSkillMarkdown } from './skillMarkdown';

export function NewSkillEditor({ factoryId, onCreated }: { factoryId: string; onCreated: (name: string) => void }) {
  const edits = useSkillEdits(NEW_SKILL);
  const create = useFactorySkillCreateMutation(factoryId);
  const { blocker, leave } = useLeaveGuard(edits.changed);

  return (
    <>
      <SharedSkillEditor
        edits={edits}
        status="Only this Factory gets the skill. Agents can load it from their next session."
        saving={create.isPending}
        error={create.error?.message}
        onDiscard={create.reset}
        onCreate={({ name, description, instructions }) =>
          create.mutate(
            { name, content: composeSkillMarkdown({ name, description, instructions }) },
            { onSuccess: () => leave(() => onCreated(name)) },
          )
        }
      />
      <DiscardChangesDialog
        blocker={blocker}
        title="Discard this new skill?"
        description="It has not been created yet."
      />
    </>
  );
}
