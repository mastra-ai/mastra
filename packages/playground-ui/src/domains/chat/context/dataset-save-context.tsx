import { useMemo } from 'react';
import type { ReactNode } from 'react';

import { DatasetSaveContext } from './dataset-save-context-value';
import type { DatasetSaveContextValue } from './dataset-save-context-value';

export type DatasetSaveProviderProps = DatasetSaveContextValue & { children: ReactNode };

/**
 * Shows "Save to dataset" on user messages and "Save full conversation to dataset" under the thread.
 *
 * @example
 * <DatasetSaveProvider
 *   loadMessages={() => client.listThreadMessages(threadId, { agentId }).then(({ messages }) => messages)}
 *   renderDialog={props => <MyDatasetSaveDialog {...props} />}
 * >
 *   <AgentChat … />
 * </DatasetSaveProvider>
 */
export function DatasetSaveProvider({ children, renderDialog, loadMessages }: DatasetSaveProviderProps) {
  const value = useMemo(() => ({ renderDialog, loadMessages }), [renderDialog, loadMessages]);
  return <DatasetSaveContext.Provider value={value}>{children}</DatasetSaveContext.Provider>;
}
