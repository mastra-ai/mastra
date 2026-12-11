import { createContext, useContext } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';

import type { SlashCommand } from '../services/commands';

export interface ComposerPreview {
  text: string;
  height: number;
}

export interface ChatCommandsApi {
  composerDraft: string;
  /**
   * The saved draft is still being read. Typing and sending wait for it, or the text read back would land
   * over what was typed, or be left out of what was sent.
   */
  composerRestoring: boolean;
  /** Why this browser could not save or read back the text. The text stays in the composer either way. */
  composerDraftError: string | undefined;
  composerPreview: ComposerPreview | undefined;
  composerInputRef: RefObject<HTMLTextAreaElement | null>;
  setComposerDraft: Dispatch<SetStateAction<string>>;
  showComposerPreview: (text: string) => void;
  clearComposerPreview: (text: string) => void;
  prefillComposer: (draft: string) => void;
  /** Resolves once this browser saved the text, so a reload gives it back from there; stays pending until then. */
  restoreComposerDraft: (draft: string) => Promise<void>;
  submitComposer: (draft: string) => void;
  commands: SlashCommand[];
  runComposerCommand: (text: string) => Promise<boolean>;
}

export const ChatCommandsContext = createContext<ChatCommandsApi | null>(null);

export function useChatCommands(): ChatCommandsApi {
  const ctx = useContext(ChatCommandsContext);
  if (!ctx) throw new Error('useChatCommands must be used within a ChatCommandsProvider');
  return ctx;
}
