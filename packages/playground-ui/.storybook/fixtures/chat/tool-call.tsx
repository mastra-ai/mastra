import type { ReactNode } from 'react';
import { fn } from 'storybook/test';
import { ToolCallProvider } from '@/domains/chat/context/tool-call-context';
import type { ToolCallContextValue } from '@/domains/chat/context/tool-call-context';
import { TooltipProvider } from '@/ds/components/Tooltip';

type ToolCallActions = Pick<
  ToolCallContextValue,
  | 'approveToolcall'
  | 'declineToolcall'
  | 'approveToolcallGenerate'
  | 'declineToolcallGenerate'
  | 'approveNetworkToolcall'
  | 'declineNetworkToolcall'
>;

/** Spies for the chat's tool call actions. Storybook clears them before each story renders. */
// eslint-disable-next-line react-refresh/only-export-components -- the spies and the provider they feed go together
export function toolCallSpies(): ToolCallActions {
  return {
    approveToolcall: fn(),
    declineToolcall: fn(),
    approveToolcallGenerate: fn(),
    declineToolcallGenerate: fn(),
    approveNetworkToolcall: fn(),
    declineNetworkToolcall: fn(),
  };
}

interface StudioToolCallProps extends Partial<Omit<ToolCallContextValue, keyof ToolCallActions>> {
  actions: ToolCallActions;
  children: ReactNode;
}

/** The tool call context Studio's chat wraps every tool card in (`ToolCallProvider`), with spies for its actions. */
export function StudioToolCall({
  actions,
  isRunning = false,
  toolCallApprovals = {},
  networkToolCallApprovals = {},
  approvalOptions,
  children,
}: StudioToolCallProps) {
  return (
    <TooltipProvider>
      <ToolCallProvider
        {...actions}
        isRunning={isRunning}
        toolCallApprovals={toolCallApprovals}
        networkToolCallApprovals={networkToolCallApprovals}
        approvalOptions={approvalOptions}
      >
        <div className="w-full max-w-3xl p-4">{children}</div>
      </ToolCallProvider>
    </TooltipProvider>
  );
}
