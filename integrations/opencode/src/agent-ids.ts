// Agent ids share OpenCode's global namespace, so they carry a prefix; users set models under them.
// No imports: `texts.ts` loads this in every bundle, the TUI entry included.
export const AGENT_IDS = { observer: 'mastra-observer', reflector: 'mastra-reflector' } as const;
