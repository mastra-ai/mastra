import type { WorkspaceUnavailableReason } from '@mastra/client-js';
import type { ReactNode } from 'react';

/**
 * Says why the workspace couldn't be read, with the actions the host has for it (e.g. waking its sandbox). A server
 * older than `reason` sends none.
 */
export type UnavailableRenderer = (reason: WorkspaceUnavailableReason | undefined) => ReactNode;
