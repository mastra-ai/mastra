import { createContext, use } from 'react';
import { cn } from '@/lib/utils';

/** Set by `CardUpdating` while the host loads newer figures over the ones a card shows. */
export const CardUpdatingContext = createContext(false);

/** Whether a card sits inside `CardUpdating`. */
export const useCardUpdating = () => use(CardUpdatingContext);

/** The fade a card's figures take while it updates. */
export const updatingFade = (updating: boolean) => cn('transition-opacity duration-200', updating && 'opacity-50');
