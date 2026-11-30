import { NewSkillEditor as SharedNewSkillEditor } from '@mastra/playground-ui/domains/skills/new-skill-editor';
import { useNewSkillDraft } from '@mastra/playground-ui/domains/skills/use-new-skill-draft';

import { useFactorySkillCreateMutation } from '../../../../../hooks/useFactorySkills';
import { useLeaveGuard } from '../../hooks/useLeaveGuard';
import { DiscardChangesDialog } from '../DiscardChangesDialog';
import { composeSkillMarkdown } from './skillMarkdown';

export function NewSkillEditor({ factoryId, onCreated }: { factoryId: string; onCreated: (name: string) => void }) {
  const state = useNewSkillDraft();
  const create = useFactorySkillCreateMutation(factoryId);
  const { blocker, leave } = useLeaveGuard(state.changed);

  return (
    <>
      <SharedNewSkillEditor
        state={state}
        status="Only this Factory gets the skill. Agents can load it from their next session."
        creating={create.isPending}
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
