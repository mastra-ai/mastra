import { useState } from 'react';

export interface SavedSkill {
  description: string;
  instructions: string;
}

/** Unsaved edits over a saved skill. Hosts read `changed` to guard leaving. */
export function useSkillEdits(saved: SavedSkill, { pending = false }: { pending?: boolean } = {}) {
  const [editedDescription, setEditedDescription] = useState<string>();
  const [editedInstructions, setEditedInstructions] = useState<string>();
  const description = editedDescription ?? saved.description;
  const instructions = editedInstructions ?? saved.instructions;
  // While a save is in flight, an edit back to the saved value stays an edit.
  const asEdit = (value: string, current: string) => (value === current && !pending ? undefined : value);

  return {
    description,
    instructions,
    changed: description !== saved.description || instructions !== saved.instructions,
    setDescription: (value: string) => setEditedDescription(asEdit(value, saved.description)),
    setInstructions: (value: string) => setEditedInstructions(asEdit(value, saved.instructions)),
    discard: () => {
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
