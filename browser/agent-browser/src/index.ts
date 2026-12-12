// Main exports
export { AgentBrowser } from './agent-browser';

// Type exports
export type { BrowserConfig } from './types';
export type { AgentBrowserConfig, ActionSnapshotFields, BatchResult, BatchStepResult } from './agent-browser';
export type { CreateAgentBrowserThreadManager } from './thread-manager';

// Thread manager (for custom providers e.g. @mastra/browser-firecrawl)
export { AgentBrowserThreadManager } from './thread-manager';
export type { AgentBrowserThreadManagerConfig, AgentBrowserSession } from './thread-manager';

// Playwright browser session (for custom providers)
export { BrowserManager } from './browser-manager';
export type { BrowserLaunchOptions, EnhancedSnapshot, SnapshotRef, SnapshotOptions } from './browser-manager';

// Utility exports
export { getBrowserPid } from './utils';

// Tool exports
export { createAgentBrowserTools, BROWSER_TOOLS } from './tools';
export type { BrowserToolName } from './tools';

// Schema exports
export {
  // Core
  gotoInputSchema,
  snapshotInputSchema,
  clickInputSchema,
  typeInputSchema,
  pressInputSchema,
  selectInputSchema,
  scrollInputSchema,
  closeInputSchema,
  // Extended
  hoverInputSchema,
  backInputSchema,
  dialogInputSchema,
  waitInputSchema,
  tabsInputSchema,
  dragInputSchema,
  // Batch
  batchInputSchema,
  batchStepSchema,
  BATCH_ACTIONS,
  MAX_BATCH_STEPS,
  // Escape hatch
  evaluateInputSchema,
  // All schemas
  browserSchemas,
} from './schemas';

export type {
  GotoInput,
  SnapshotInput,
  ClickInput,
  TypeInput,
  PressInput,
  SelectInput,
  ScrollInput,
  CloseInput,
  HoverInput,
  BackInput,
  DialogInput,
  WaitInput,
  TabsInput,
  DragInput,
  EvaluateInput,
  BatchInput,
  BatchStep,
  BatchAction,
} from './schemas';
