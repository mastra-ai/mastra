/**
 * AgentBrowser Tool Schemas
 *
 * Flat schemas for browser tools. Each tool has a single-purpose schema
 * without discriminated unions, making them easier for LLMs to understand.
 *
 * Tools:
 * - Core: goto, snapshot, click, type, press, select, scroll, close
 * - Extended: hover, back, dialog, wait, tabs, drag
 * - Batch: batch (runs several of the above in one call)
 * - Escape Hatch: evaluate
 */

import { z } from 'zod';

// =============================================================================
// Core Tools (9)
// =============================================================================

/**
 * browser_goto - Navigate to a URL
 */
export const gotoInputSchema = z.object({
  url: z.string().describe('The URL to navigate to'),
  waitUntil: z
    .enum(['load', 'domcontentloaded', 'networkidle'])
    .optional()
    .describe('When to consider navigation complete (default: domcontentloaded)'),
  timeout: z.number().optional().describe('Navigation timeout in milliseconds'),
});
export type GotoInput = z.output<typeof gotoInputSchema>;

/**
 * browser_snapshot - Get accessibility tree snapshot
 */
export const snapshotInputSchema = z.object({
  interactiveOnly: z.boolean().optional().describe('Only include interactive elements (default: true)'),
  maxDepth: z.number().optional().describe('Maximum depth of the tree to return'),
});
export type SnapshotInput = z.output<typeof snapshotInputSchema>;

/**
 * browser_click - Click an element
 */
export const clickInputSchema = z.object({
  ref: z.string().describe('Element ref from snapshot (e.g., @e5)'),
  button: z.enum(['left', 'right', 'middle']).optional().describe('Mouse button (default: left)'),
  clickCount: z.number().optional().describe('Number of clicks (default: 1, use 2 for double-click)'),
  modifiers: z
    .array(z.enum(['Alt', 'Control', 'Meta', 'Shift']))
    .optional()
    .describe('Modifier keys to hold'),
  waitUntil: z
    .enum(['load', 'domcontentloaded', 'networkidle'])
    .optional()
    .describe('If the click triggers a navigation, wait for this page load state before returning'),
  timeout: z.number().nonnegative().optional().describe('Timeout in milliseconds for the click and optional waitUntil'),
});
export type ClickInput = z.output<typeof clickInputSchema>;

/**
 * browser_type - Type text into an element
 */
export const typeInputSchema = z.object({
  ref: z.string().describe('Element ref from snapshot'),
  text: z.string().describe('Text to type'),
  clear: z.boolean().optional().describe('Clear existing content before typing (default: false)'),
  delay: z.number().optional().describe('Delay between keystrokes in ms'),
});
export type TypeInput = z.output<typeof typeInputSchema>;

/**
 * browser_press - Press a keyboard key
 */
export const pressInputSchema = z.object({
  key: z.string().describe('Key to press (e.g., Enter, Tab, Escape, Control+a)'),
  modifiers: z
    .array(z.enum(['Alt', 'Control', 'Meta', 'Shift']))
    .optional()
    .describe('Modifier keys to hold'),
  waitUntil: z
    .enum(['load', 'domcontentloaded', 'networkidle'])
    .optional()
    .describe('If the key press triggers a navigation, wait for this page load state before returning'),
  timeout: z.number().nonnegative().optional().describe('Timeout in milliseconds for the optional waitUntil'),
});
export type PressInput = z.output<typeof pressInputSchema>;

/**
 * browser_select - Select option from dropdown
 */
export const selectInputSchema = z
  .object({
    ref: z.string().describe('Select element ref from snapshot'),
    value: z.string().optional().describe('Option value to select'),
    label: z.string().optional().describe('Option label to select'),
    index: z.number().int().min(0).optional().describe('Option index to select (0-based)'),
    waitUntil: z
      .enum(['load', 'domcontentloaded', 'networkidle'])
      .optional()
      .describe('If the selection triggers a navigation, wait for this page load state before returning'),
    timeout: z
      .number()
      .nonnegative()
      .optional()
      .describe('Timeout in milliseconds for the selection and optional waitUntil'),
  })
  .superRefine((data, ctx) => {
    if (data.value === undefined && data.label === undefined && data.index === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'At least one of value, label, or index is required',
      });
    }
  });
export type SelectInput = z.output<typeof selectInputSchema>;

/**
 * browser_scroll - Scroll the page or element
 */
export const scrollInputSchema = z.object({
  direction: z.enum(['up', 'down', 'left', 'right']).describe('Scroll direction'),
  amount: z.number().optional().describe('Scroll amount in pixels (default: 300)'),
  ref: z.string().optional().describe('Element ref to scroll (scrolls page if omitted)'),
});
export type ScrollInput = z.output<typeof scrollInputSchema>;

/**
 * browser_close - Close the browser
 */
export const closeInputSchema = z.object({});
export type CloseInput = z.output<typeof closeInputSchema>;

// =============================================================================
// Extended Tools (7)
// =============================================================================

/**
 * browser_hover - Hover over an element
 */
export const hoverInputSchema = z.object({
  ref: z.string().describe('Element ref from snapshot'),
});
export type HoverInput = z.output<typeof hoverInputSchema>;

/**
 * browser_back - Go back in browser history
 */
export const backInputSchema = z.object({});
export type BackInput = z.output<typeof backInputSchema>;

/**
 * browser_dialog - Click an element that triggers a dialog and handle it
 */
export const dialogInputSchema = z.object({
  triggerRef: z.string().describe('Element ref that triggers the dialog (e.g., @e5)'),
  action: z.enum(['accept', 'dismiss']).describe('Accept or dismiss the dialog'),
  text: z.string().optional().describe('Text to enter for prompt dialogs'),
});
export type DialogInput = z.output<typeof dialogInputSchema>;

/**
 * browser_wait - Wait for an element or condition
 */
export const waitInputSchema = z.object({
  ref: z.string().optional().describe('Element ref to wait for'),
  state: z
    .enum(['visible', 'hidden', 'attached', 'detached'])
    .optional()
    .describe('State to wait for (default: visible)'),
  timeout: z
    .number()
    .nonnegative()
    .optional()
    .describe(
      'With a ref: maximum wait in ms (default: 5000). Without a ref: pause this long, at most 10000. Omit both ref and timeout to wait for the page to finish loading (up to 5000).',
    ),
});
export type WaitInput = z.output<typeof waitInputSchema>;

/**
 * browser_tabs - Manage browser tabs
 */
export const tabsInputSchema = z
  .object({
    action: z.enum(['list', 'new', 'switch', 'close']).describe('Tab action'),
    index: z.number().int().min(0).optional().describe('Tab index for switch/close'),
    url: z.string().optional().describe('URL to open in new tab'),
  })
  .superRefine((value, ctx) => {
    if (value.action === 'switch' && value.index === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['index'],
        message: 'index is required when action is "switch"',
      });
    }
  });
export type TabsInput = z.output<typeof tabsInputSchema>;

/**
 * browser_drag - Drag an element to another element
 */
export const dragInputSchema = z
  .object({
    sourceRef: z.string().optional().describe('Element ref to drag from (e.g., @e5)'),
    targetRef: z.string().optional().describe('Element ref to drag to (e.g., @e7)'),
    sourceSelector: z.string().optional().describe('CSS selector for source element (use if ref not available)'),
    targetSelector: z.string().optional().describe('CSS selector for target element (use if ref not available)'),
  })
  .superRefine((data, ctx) => {
    if (!data.sourceRef && !data.sourceSelector) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['sourceRef'],
        message: 'Either sourceRef or sourceSelector is required',
      });
    }
    if (!data.targetRef && !data.targetSelector) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['targetRef'],
        message: 'Either targetRef or targetSelector is required',
      });
    }
  });
export type DragInput = z.output<typeof dragInputSchema>;

// =============================================================================
// Utility (1)
// =============================================================================

/**
 * browser_screenshot - Capture a screenshot of the current page
 */
export const screenshotInputSchema = z.object({
  fullPage: z
    .boolean()
    .optional()
    .describe('Capture the full scrollable page instead of just the viewport (default: false)'),
  path: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Also save the PNG to this path in your workspace, so you can treat it as a normal file (attach, commit, view). Missing folders are created.',
    ),
});
export type ScreenshotInput = z.output<typeof screenshotInputSchema>;

// =============================================================================
// Escape Hatch (1)
// =============================================================================

/**
 * browser_evaluate - Execute JavaScript in the browser
 */
export const evaluateInputSchema = z.object({
  script: z
    .string()
    .describe(
      'JavaScript expression to evaluate in the browser and return the result. Do not use `return` — write a bare expression like `document.title` or `1 + 1`. For async code, wrap in an async IIFE: `(async () => { ... })()`.',
    ),
  arg: z.unknown().optional().describe('Argument to pass to the script (JSON-serializable)'),
});
export type EvaluateInput = z.output<typeof evaluateInputSchema>;

// =============================================================================
// Batch
// =============================================================================

/** Actions that can run inside browser_batch. */
export const BATCH_ACTIONS = ['click', 'type', 'press', 'select', 'hover', 'scroll', 'wait', 'goto'] as const;
export type BatchAction = (typeof BATCH_ACTIONS)[number];

/** Most steps a single browser_batch call accepts. */
export const MAX_BATCH_STEPS = 20;

/**
 * One step of browser_batch. Flat on purpose: `action` picks the tool, and the
 * other fields are that tool's inputs. Each step is checked against its own
 * tool's schema when it runs.
 */
export const batchStepSchema = z.object({
  action: z
    .enum(BATCH_ACTIONS)
    .describe('Which action to run: click, type, press, select, hover, scroll, wait or goto'),
  ref: z
    .string()
    .optional()
    .describe('Element ref from the latest snapshot (click, type, select, hover, wait, scroll)'),
  text: z.string().optional().describe('Text to type (type)'),
  clear: z.boolean().optional().describe('Clear the field before typing (type)'),
  key: z.string().optional().describe('Key to press, e.g. Enter or Tab (press)'),
  value: z.string().optional().describe('Option value (select)'),
  label: z.string().optional().describe('Option label (select)'),
  index: z.number().int().min(0).optional().describe('Option index, 0-based (select)'),
  url: z.string().optional().describe('URL to open (goto)'),
  direction: z.enum(['up', 'down', 'left', 'right']).optional().describe('Scroll direction (scroll)'),
  amount: z.number().optional().describe('Scroll amount in pixels (scroll)'),
  state: z.enum(['visible', 'hidden', 'attached', 'detached']).optional().describe('Element state to wait for (wait)'),
  waitUntil: z
    .enum(['load', 'domcontentloaded', 'networkidle'])
    .optional()
    .describe('Page load state to wait for when the step navigates (click, press, select, goto)'),
  timeout: z.number().nonnegative().optional().describe('Timeout for this step in ms'),
});
export type BatchStep = z.output<typeof batchStepSchema>;

/**
 * browser_batch - Run several actions in order in one call
 */
export const batchInputSchema = z.object({
  steps: z
    .array(batchStepSchema)
    .min(1)
    .max(MAX_BATCH_STEPS)
    .describe(`Actions to run in order, 1 to ${MAX_BATCH_STEPS}. Refs must come from the latest snapshot.`),
});
export type BatchInput = z.output<typeof batchInputSchema>;

// =============================================================================
// All Schemas
// =============================================================================

export const browserSchemas = {
  // Core
  goto: gotoInputSchema,
  snapshot: snapshotInputSchema,
  click: clickInputSchema,
  type: typeInputSchema,
  press: pressInputSchema,
  select: selectInputSchema,
  scroll: scrollInputSchema,
  close: closeInputSchema,
  // Extended
  hover: hoverInputSchema,
  back: backInputSchema,
  dialog: dialogInputSchema,
  wait: waitInputSchema,
  tabs: tabsInputSchema,
  drag: dragInputSchema,
  // Utility
  screenshot: screenshotInputSchema,
  // Batch
  batch: batchInputSchema,
  // Escape hatch
  evaluate: evaluateInputSchema,
} as const;
