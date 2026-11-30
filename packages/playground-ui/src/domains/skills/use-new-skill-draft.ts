import { useState } from 'react';

export interface NewSkillDraft {
  name: string;
  description: string;
  instructions: string;
}

/** Draft of a skill not created yet. Hosts read `changed` to guard leaving. */
export function useNewSkillDraft() {
  const [draft, setDraft] = useState<NewSkillDraft>({ name: '', description: '', instructions: '' });
  return {
    draft,
    setDraft,
    changed: draft.name !== '' || draft.description !== '' || draft.instructions !== '',
    reset: () => setDraft({ name: '', description: '', instructions: '' }),
  };
}

export type NewSkillDraftState = ReturnType<typeof useNewSkillDraft>;
