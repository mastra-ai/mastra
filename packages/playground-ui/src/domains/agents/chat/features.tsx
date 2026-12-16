/* oxlint-disable react/only-export-components -- provider and its hooks intentionally share this module */
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { createContext, useContext, useMemo, useState } from 'react';
import type { ComponentType, Dispatch, ReactNode, SetStateAction } from 'react';
import type { ComposerAttachment } from './attachments/composer-attachments';
import { ThreadInputContext } from './drafts/thread-input-context';
import type { ThreadProps } from './thread';
import type { AgentSettingsType } from './types';
import type { ToolSource } from '@/domains/chat/activity/model/activity-words';
import type { ConnectPromptOptions, ToolApprovalOptions } from '@/domains/chat/context/tool-call-context';
import type { ActivityAppearance } from '@/ds/components/ai/activity';

export interface AgentChatDraft {
  text: string;
  attachments: ComposerAttachment[];
}

export interface AgentChatDraftStatus {
  restoring?: boolean;
  saving?: boolean;
  error?: string;
}

export interface AgentChatThreadInput {
  threadInput: string;
  setThreadInput: Dispatch<SetStateAction<string>>;
  draft?: AgentChatDraft;
  updateDraft?: Dispatch<SetStateAction<AgentChatDraft>>;
  draftStatus?: AgentChatDraftStatus;
}

export interface AgentChatReadAloud {
  isSpeaking: boolean;
  readAloud: (text: string) => void;
  stop: () => void;
}

export interface AgentChatBrowser {
  hasSession: boolean;
  viewMode: string;
}

/**
 * Studio-only pieces. Nodes are pre-built by the host so this package never
 * imports voice, browser, or permission modules.
 */
export interface AgentChatSlots {
  LoadingSkeleton?: ComponentType;
  channelsCard?: (agentId: string) => ReactNode;
  browserThumbnail?: (agentName?: string) => ReactNode;
  modelWarning?: ReactNode;
  modelSwitcher?: ReactNode;
  modelSettings?: (agentId: string) => ReactNode;
  speechInput?: (props: { agentId?: string; onTranscript: (text: string) => void }) => ReactNode;
  voiceCallPanel?: ReactNode;
  voiceCallButton?: ReactNode;
  /** Rendered inside a message row, under its actions (a per-message action such as branching). */
  messageFooter?: (message: MastraDBMessage) => ReactNode;
  /** Rendered right after a message row inside its turn (e.g. an inline fork marker). */
  afterMessage?: (message: MastraDBMessage) => ReactNode;
  /** A status line under the composer: where the run happens, what it costs, what it remembers. */
  composerStatus?: ReactNode;
  /** Above the first message, such as where a channel thread started. */
  transcriptStart?: ReactNode;
  /** In place of the agent's name in an empty thread's greeting, such as a picker of other agents to talk to. */
  welcomeAgentName?: ReactNode;
  /** In place of `TranscriptAnnotations`: what selecting text in the transcript offers, and the marks of what was added. */
  transcriptAnnotations?: ReactNode;
  /** In place of `ComposerAnnotations`: the passages waiting in the composer. */
  composerAnnotations?: ReactNode;
}

export interface AgentChatObservationalMemory {
  setIsObservingFromStream: (value: boolean) => void;
  setIsReflectingFromStream: (value: boolean) => void;
  signalObservationsUpdated: () => void;
  setStreamProgress: (data: any) => void;
  markCycleIdActivated: (cycleId: string) => void;
}

export interface AgentChatFeatures {
  canExecute?: boolean;
  threadInput?: AgentChatThreadInput;
  readAloud?: AgentChatReadAloud;
  browser?: AgentChatBrowser;
  slots?: AgentChatSlots;
  observationalMemory?: AgentChatObservationalMemory;
  refreshWorkingMemory?: () => void | Promise<unknown>;
  modelOverride?: string;
  settings?: AgentSettingsType;
  mcpAppTools?: ThreadProps['mcpAppTools'];
  /** The words on tool approval prompts, and an "Always allow" choice for the tools it accepts. */
  toolApproval?: ToolApprovalOptions;
  /** The host's own connect flow for the connect-account card's Connect buttons. */
  connectPrompt?: ConnectPromptOptions;
  /**
   * Where an empty thread's greeting and composer sit: `center` (the default) in the middle of the chat, or `bottom`
   * where an open thread docks its composer, for a chat flanked by open side panels.
   */
  landing?: 'center' | 'bottom';
  /**
   * Leaves memory activity out of the transcript: Observational Memory markers and the `current-time` signal.
   * Memory still runs and every message is still stored; the chat just doesn't draw them.
   */
  hideMemoryActivity?: boolean;
  /**
   * Signal rows to leave out of the transcript, by name: a signal's tag, the id of the state it
   * writes (which covers that state's snapshots and updates), or a notification's kind, such as
   * `['knowledge-scopes']`. The model still receives them and they are still stored. Pass a stable
   * array (a module constant): a new one each render redraws the transcript.
   */
  hiddenSignals?: readonly string[];
  /**
   * Where context signals (state signals such as knowledge scopes) draw: `own-row` (the default) as messages of their
   * own, or `with-tools` as the first rows of the reply they lead into, beside its tool calls and folding with them,
   * their text and its copy inside the row.
   */
  contextSignals?: 'own-row' | 'with-tools';
  /** How a reply's runs of tool calls fold. Leave it out for the default: runs of 3 or more fold into "3 steps". */
  toolActivity?: ToolActivityOptions;
  /**
   * How the transcript's tool calls, signals and other activity lines read: `row` (the default) on a hover surface,
   * `inline` as text whose line lifts on hover.
   */
  activityAppearance?: ActivityAppearance;
}

export interface ToolActivityOptions {
  /** Folds runs of calls into one line. `false` keeps every call its own row. Defaults to `true`. */
  collapses?: boolean;
  /** How many calls in a row fold. Context signals join a run but never count toward it. Defaults to 3. */
  collapseFrom?: number;
  /**
   * What the folded line says: `count` (the default) the number of steps, "3 steps"; `words` what the running call is
   * doing ("Using Slack"), then what they all did ("Used Slack, ran code"), only the part that changed rolling.
   */
  summary?: 'count' | 'words';
  /** Names the integration a call comes from, so `words` read "Used Slack" rather than the tool's name. */
  toolSource?: ToolSource;
}

const EMPTY_FEATURES: AgentChatFeatures = { canExecute: true };

const AgentChatFeaturesContext = createContext<AgentChatFeatures>(EMPTY_FEATURES);

export function AgentChatFeaturesProvider({ value, children }: { value: AgentChatFeatures; children: ReactNode }) {
  const parent = useContext(AgentChatFeaturesContext);
  const merged = useMemo(
    () => ({
      ...parent,
      ...value,
      slots: { ...parent.slots, ...value.slots },
    }),
    [parent, value],
  );
  return <AgentChatFeaturesContext.Provider value={merged}>{children}</AgentChatFeaturesContext.Provider>;
}

export function useAgentChatFeatures() {
  return useContext(AgentChatFeaturesContext);
}

export function useAgentThreadInput(threadId?: string): AgentChatThreadInput {
  const input = useContext(ThreadInputContext);
  const draft = input.drafts?.get(threadId);
  return {
    threadInput: input.getThreadInput(threadId),
    setThreadInput: value => input.setThreadInputForThread(threadId, value),
    draft,
    updateDraft: input.drafts ? value => input.drafts?.update(threadId, value) : undefined,
    draftStatus: input.drafts?.status,
  };
}

const LocalThreadInputContext = createContext<AgentChatThreadInput | null>(null);

/** Shared composer state for hosts that do not persist drafts. */
export function FallbackThreadInputProvider({ children }: { children: ReactNode }) {
  const [draft, setDraft] = useState<AgentChatDraft>({ text: '', attachments: [] });
  const value = useMemo<AgentChatThreadInput>(
    () => ({
      threadInput: draft.text,
      setThreadInput: next => {
        setDraft(previous => ({
          ...previous,
          text: typeof next === 'function' ? next(previous.text) : next,
        }));
      },
      draft,
      updateDraft: setDraft,
    }),
    [draft],
  );
  return <LocalThreadInputContext.Provider value={value}>{children}</LocalThreadInputContext.Provider>;
}

export function useResolvedThreadInput(): AgentChatThreadInput {
  const { threadInput } = useAgentChatFeatures();
  const local = useContext(LocalThreadInputContext);
  if (threadInput) return threadInput;
  if (local) return local;
  throw new Error('Thread input is unavailable');
}

export const NOOP_OBSERVATIONAL_MEMORY: AgentChatObservationalMemory = {
  setIsObservingFromStream: () => {},
  setIsReflectingFromStream: () => {},
  signalObservationsUpdated: () => {},
  setStreamProgress: () => {},
  markCycleIdActivated: () => {},
};
