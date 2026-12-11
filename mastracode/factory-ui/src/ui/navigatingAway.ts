import { createContext } from 'react';

/**
 * Whether the app's router is headed to another page than `pathname`, read when called: the page a
 * navigation is loading, else the one on screen. Absent outside `createAppRouter`.
 */
export const NavigatingAwayContext = createContext<((pathname: string) => boolean) | undefined>(undefined);
