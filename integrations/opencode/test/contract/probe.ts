import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from '@opencode/plugin';
import { root } from './harness.js';
import type { PluginEntry } from './harness.js';

/** The probe plugin, loaded by path like a user's local plugin. */
export const PROBE_PLUGIN: PluginEntry = {
  package: fileURLToPath(new URL('../fixtures/probe-plugin/', import.meta.url)),
};

/** Where recorded `context` hook payloads go. */
export const CONTEXT_FIXTURES = fileURLToPath(new URL('../fixtures/context/', import.meta.url));

/** A hook message as the probe recorded it (plain JSON). */
export interface RecordedMessage {
  id?: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: { type: string; id?: string; name?: string; text?: string; [key: string]: unknown }[];
  metadata?: Record<string, unknown>;
}

/** One `context` (or `compaction`, or rewritten `generate`) hook call as the probe recorded it. */
export interface RecordedCall {
  sessionID: string;
  agent: string;
  model?: { id: string; providerID: string };
  system?: string[];
  messages: RecordedMessage[];
  tools?: string[];
  options?: Record<string, unknown>;
}

/** Outcome of one helper-session request. */
export interface HelperResult {
  via: string;
  nonce: string;
  parentID: string;
  childID?: string;
  agentModel?: { id: string; providerID: string };
  text?: string;
  tokens?: { input: number; output: number };
  error?: string;
  ms: number;
}

/** What the probe plugin keeps on `globalThis`; see test/fixtures/probe-plugin/index.mjs. */
export interface ProbeState {
  evaluations: string[];
  setups: string[];
  contexts: Plugin.Context[];
  context: RecordedCall[];
  generate: RecordedCall[];
  compaction: RecordedCall[];
  triggers: Set<string>;
  helper: HelperResult[];
  compactionResult?: (event: { sessionID: string; messages: RecordedMessage[] }) => unknown;
  helperCall(ctx: Plugin.Context, parentID: string, via: string): Promise<HelperResult>;
}

/** The probe's process-wide state; undefined until the host loads the probe once. */
export function probe(): ProbeState {
  const state = (globalThis as Record<symbol, ProbeState | undefined>)[Symbol.for('mastra-om.probe')];
  if (!state) throw new Error('The probe plugin has not been loaded yet');
  return state;
}

/** Text of a recorded message, all text parts joined. */
export function textOf(message: RecordedMessage): string {
  return message.content.map((part) => (typeof part.text === 'string' ? part.text : '')).join('');
}

/**
 * Writes recorded calls to test/fixtures/context/<name>.json when MASTRA_OM_RECORD is set.
 * The test root is replaced with `<root>` so fixtures do not depend on the machine, and system
 * parts are cut to their first 300 characters because they hold OpenCode's whole system prompt.
 */
export function record(name: string, calls: RecordedCall[]): void {
  if (!process.env.MASTRA_OM_RECORD) return;
  const trimmed = calls.map((call) => ({
    ...call,
    system: call.system?.map((text) => (text.length > 300 ? `${text.slice(0, 300)}...` : text)),
  }));
  const json = JSON.stringify(trimmed, null, 2);
  const escaped = JSON.stringify(root).slice(1, -1);
  const portable = json.replaceAll(escaped, '<root>').replaceAll(root.replaceAll('\\', '/'), '<root>');
  mkdirSync(CONTEXT_FIXTURES, { recursive: true });
  writeFileSync(path.join(CONTEXT_FIXTURES, `${name}.json`), `${portable}\n`);
}
