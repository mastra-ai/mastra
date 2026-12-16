import type { ReactNode } from 'react';
import { createContext, useContext, useMemo } from 'react';
import type { ConnectPromptProvider } from '@/domains/connect/types';
import type { ToolApprovalLabels } from '@/ds/components/ai/tool-approval';

/** How a host's approval prompts look and read, and whether they offer "Always allow". */
export interface ToolApprovalOptions {
  /** `card` shows a waiting call as a `ToolApprovalCard` instead of inline under the tool's row. */
  variant?: 'inline' | 'card';
  labels?: Partial<ToolApprovalLabels>;
  /** The card's line under the title for a tool, such as the app and account it acts as. */
  describe?: (toolName: string) => ReactNode;
  /**
   * Which tools may be kept allowed, and the call that keeps one allowed. A prompt offers "Always
   * allow" only for the tools `canAlwaysAllow` accepts, and approves the call once `alwaysAllow` resolves.
   */
  alwaysAllow?: {
    canAlwaysAllow: (toolName: string) => boolean;
    alwaysAllow: (toolName: string) => Promise<void>;
  };
}

/** How a host connects a provider from the `request_connection` card, in place of the card's own popup. */
export interface ConnectPromptOptions {
  /**
   * Runs the host's connect flow for one of the card's providers. Resolves `active` once it is
   * connected, which resumes a paused call (the tool still checks with the platform), or
   * `cancelled` when the user backs out, which leaves the call waiting so they can try again.
   */
  connect: (provider: ConnectPromptProvider) => Promise<'active' | 'cancelled'>;
  /**
   * Providers the host knows are connected though the card didn't see it happen, such as a
   * channel whose sign-in sent the browser away and back.
   */
  isConnected?: (providerId: string) => boolean;
}

export interface ToolCallContextValue {
  approveToolcall: (toolCallId: string, resumeData?: unknown) => void | Promise<void>;
  declineToolcall: (toolCallId: string) => void;
  approveToolcallGenerate: (toolCallId: string) => void;
  declineToolcallGenerate: (toolCallId: string) => void;
  approveNetworkToolcall: (toolName: string, runId?: string) => void;
  declineNetworkToolcall: (toolName: string, runId?: string) => void;
  isRunning: boolean;
  toolCallApprovals: { [toolCallId: string]: { status: 'approved' | 'declined' } };
  networkToolCallApprovals: { [toolName: string]: { status: 'approved' | 'declined' } };
  approvalOptions?: ToolApprovalOptions;
  connectOptions?: ConnectPromptOptions;
}

const ToolCallContext = createContext<ToolCallContextValue | undefined>(undefined);

interface ToolCallProviderProps extends ToolCallContextValue {
  children: ReactNode;
}

export function ToolCallProvider({
  children,
  approveToolcall,
  declineToolcall,
  approveToolcallGenerate,
  declineToolcallGenerate,
  approveNetworkToolcall,
  declineNetworkToolcall,
  isRunning,
  toolCallApprovals,
  networkToolCallApprovals,
  approvalOptions,
  connectOptions,
}: ToolCallProviderProps) {
  const value = useMemo<ToolCallContextValue>(
    () => ({
      approveToolcall,
      declineToolcall,
      approveToolcallGenerate,
      declineToolcallGenerate,
      approveNetworkToolcall,
      declineNetworkToolcall,
      isRunning,
      toolCallApprovals,
      networkToolCallApprovals,
      approvalOptions,
      connectOptions,
    }),
    [
      approveToolcall,
      declineToolcall,
      approveToolcallGenerate,
      declineToolcallGenerate,
      approveNetworkToolcall,
      declineNetworkToolcall,
      isRunning,
      toolCallApprovals,
      networkToolCallApprovals,
      approvalOptions,
      connectOptions,
    ],
  );

  return <ToolCallContext.Provider value={value}>{children}</ToolCallContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components -- provider and its hook intentionally share this module
export function useToolCall() {
  const context = useContext(ToolCallContext);

  if (!context) {
    throw new Error('useToolCall must be used within a ToolCallProvider');
  }

  return context;
}

// eslint-disable-next-line react-refresh/only-export-components -- provider and its hook intentionally share this module
export function useOptionalToolCall() {
  return useContext(ToolCallContext);
}
