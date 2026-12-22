import type { InstructionBlock } from './types';

/** A block's place in the list: where it drags from, and what it is named by. */
export const blockIndex = (items: Array<InstructionBlock>, blockId: string) =>
  items.findIndex(item => item.id === blockId);

/** A block's name, from its place in the list: the editor, drag handle and dialogs all use it. */
export const blockLabel = (index: number) => `Block ${index + 1}`;

export const replaceBlock = (items: Array<InstructionBlock>, blockId: string, next: InstructionBlock) =>
  items.map(item => (item.id === blockId ? next : item));

export const removeBlock = (items: Array<InstructionBlock>, blockId: string) =>
  items.filter(item => item.id !== blockId);
