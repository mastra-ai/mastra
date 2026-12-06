import { prefix } from '@inner/dynamic-leaf';

export const lazy = (name: string): string => `${prefix()}:${name}`;
