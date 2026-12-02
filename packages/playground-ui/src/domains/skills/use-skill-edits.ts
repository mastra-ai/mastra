import { useState } from 'react';

export interface SavedSkill {
  description: string;
  instructions: string;
}

export interface SkillDraft extends SavedSkill {
  name: string;
}

/** The starting point of a skill not created yet: `useSkillEdits(NEW_SKILL)`. */
export const NEW_SKILL: SkillDraft = { name: '', description: '', instructions: '' };

/** Unsaved edits over a saved skill, or over `NEW_SKILL` for a new one. Hosts read `changed` to guard leaving. */
export function useSkillEdits(saved: SavedSkill & { name?: string }, { pending = false }: { pending?: boolean } = {}) {
  const savedName = saved.name ?? '';
  const [editedName, setEditedName] = useState<string>();
  const [editedDescription, setEditedDescription] = useState<string>();
  const [editedInstructions, setEditedInstructions] = useState<string>();
  const name = editedName ?? savedName;
  const description = editedDescription ?? saved.description;
  const instructions = editedInstructions ?? saved.instructions;
  // While a save is in flight, an edit back to the saved value stays an edit.
  const asEdit = (value: string, current: string) => (value === current && !pending ? undefined : value);

  return {
    name,
    description,
    instructions,
    changed: name !== savedName || description !== saved.description || instructions !== saved.instructions,
    setName: (value: string) => setEditedName(asEdit(value, savedName)),
    setDescription: (value: string) => setEditedDescription(asEdit(value, saved.description)),
    setInstructions: (value: string) => setEditedInstructions(asEdit(value, saved.instructions)),
    discard: () => {
      setEditedName(undefined);
      setEditedDescription(undefined);
      setEditedInstructions(undefined);
    },
    /** Clears the edits that were sent, keeping any typed while the save ran. */
    keepEditsMadeSince: (sent: SavedSkill) => () => {
      setEditedDescription(current => (current === sent.description ? undefined : current));
      setEditedInstructions(current => (current === sent.instructions ? undefined : current));
    },
  };
}

export type SkillEditsState = ReturnType<typeof useSkillEdits>;
