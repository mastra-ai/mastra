import type { InstructionBlock, RefInstructionBlock } from './types';
import type { JsonSchema } from '@/utils/json-schema';

/** What `AgentCMSBlocks` hands the host for each reference to a shared prompt, to draw it. */
export interface AgentCMSRefBlockSlotProps {
  index: number;
  block: RefInstructionBlock;
  onBlockChange?: (block: InstructionBlock) => void;
  onDelete?: (index: number) => void;
  onDereference?: (index: number, content: string) => void;
  className?: string;
  schema?: JsonSchema;
  readOnly?: boolean;
}

/** What a reference's loading, error and missing states need: its place in the list. */
export type AgentCMSRefBlockFrameProps = Pick<AgentCMSRefBlockSlotProps, 'index' | 'block' | 'className' | 'readOnly'>;
