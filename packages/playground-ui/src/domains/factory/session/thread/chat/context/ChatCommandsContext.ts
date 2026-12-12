import { createContext, useContext } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';

import type { SlashCommand } from '../services/commands';
import type { PendingSend } from '@/domains/agents/chat/drafts/thread-draft-storage';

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
  /**
   * Puts a message that may not have landed back before the composer's text, at most once: `send`, or without
   * one, the message a reload left pending. One `landed` says the server holds is forgotten instead. With a
   * `draftKey`, resolves once this browser saved it or could not. Resolves whether a message came back.
   */
  takePendingSend: (send?: PendingSend, landed?: (send: PendingSend) => boolean) => Promise<boolean>;
  /** Forgets the pending message with this id, which landed, so a reload does not give it back. */
  dropPendingSend: (id: string) => Promise<void>;
  /** The composer's text was sent, so the messages given back into it are forgotten and a reload skips them. */
  markDraftSent: () => Promise<void>;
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
