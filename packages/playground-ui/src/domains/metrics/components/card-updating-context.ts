import { createContext, use } from 'react';

/** Set by `CardUpdating` while the host loads newer figures over the ones a card shows. */
export const CardUpdatingContext = createContext(false);

/** Whether a card sits inside `CardUpdating`. */
export const useCardUpdating = () => use(CardUpdatingContext);
