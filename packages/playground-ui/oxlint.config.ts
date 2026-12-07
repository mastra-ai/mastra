import { copyRuleExclusions, recommended as playgroundUiRules } from '@mastra/playground-ui/oxlint';
import { defineConfig } from 'oxlint';
import rootConfig from '../../oxlint.config.ts';

// Domain components never fetch (see AGENTS.md): the host calls the data hooks and hands each part
// the records it draws. They never take loading or error flags either: the host picks the part to
// render (`XxxSkeleton` while loading, `XxxError` on failure, the part itself once data arrives).
const NEVER_FETCH_MESSAGE =
  'Domain components never fetch. The host app calls the data hook from `@mastra/react/hooks/<domain>` ' +
  'and passes the records down as props.';
const NO_LOADING_PROPS_MESSAGE =
  'Domain components never take loading or error flags. The host renders an exported `XxxSkeleton` ' +
  'while loading and an `XxxError` on failure, and the component only once its data has arrived. ' +
  'For an action, return a promise from the callback and let the component track it.';

// Modules whose hooks read from the server.
const SERVER_HOOK_MODULES = ['^@mastra\\/react(\\/|$)', '^@tanstack\\/react-query$'];
// A domain's own data hooks. `use-workflow-data` reads a step's input or output from the run already in context.
const DATA_HOOK_MODULES = ['(^|\\/)use-(?!workflow-data$)[a-z-]+-(query|list-source|data)$'];
// Hooks only a host calls. They may build on each other.
const HOST_HOOK_MODULES = [
  '(^|\\/)use-(thread-trace-spans|hosted-saved-views|observability-saved-views|columns-menu-support|live-tool-calls|download-trace-json|list-head-poll|target-filter-fields|target-agent-tools)$',
];
// Value imports of hooks that read from the server, or that only a host calls. Pure UI hooks (useState,
// useTracePanel…) pass.
const FETCHING_HOOK_MODULES = [...SERVER_HOOK_MODULES, ...DATA_HOOK_MODULES, ...HOST_HOOK_MODULES];
const LOADING_PROP_NAMES =
  '^(is(Loading|Fetching|Pending|Error|Updating|Refetching|Submitting|Deleting|Downloading|Saving|PlaceholderData|Flagging|Tagging|Requesting|Importing|Creating|Duplicating|Renaming)\\w*|is[A-Z]\\w*Loading|loading)$';

/**
 * Flags a value import of a hook whose name matches `names` from one of `modules`, and a value
 * re-export of a server hook: a domain barrel hands hosts its own hooks, never `@mastra/react`'s.
 */
const fetchingHookImports = (names: string, modules = FETCHING_HOOK_MODULES) =>
  [
    ...modules.map(
      pattern =>
        `ImportDeclaration[importKind!="type"][source.value=/${pattern}/] > ImportSpecifier[importKind!="type"][imported.name=/${names}/]`,
    ),
    ...SERVER_HOOK_MODULES.flatMap(pattern => [
      `ExportNamedDeclaration[exportKind!="type"][source.value=/${pattern}/] > ExportSpecifier[exportKind!="type"][local.name=/${names}/]`,
      `ExportAllDeclaration[exportKind!="type"][source.value=/${pattern}/]`,
    ]),
  ].join(', ');

// A request helper (`makeSSOLoginRequest`…) and `fetch` itself reach the server without a hook.
const neverRequestSelectors = [
  {
    selector: fetchingHookImports('^(make[A-Z]\\w*Request|fetch[A-Z]\\w*)$', SERVER_HOOK_MODULES),
    message: NEVER_FETCH_MESSAGE,
  },
  {
    selector: [
      'CallExpression[callee.name="fetch"]',
      'CallExpression[callee.object.name=/^(window|globalThis|self)$/][callee.property.name="fetch"]',
    ].join(', '),
    message: NEVER_FETCH_MESSAGE,
  },
];

const fetchingHookSelector = {
  selector: fetchingHookImports('^use[A-Z]'),
  message: NEVER_FETCH_MESSAGE,
};

const neverFetchSelectors = [
  fetchingHookSelector,
  ...neverRequestSelectors,
  {
    selector: `TSPropertySignature[key.name=/${LOADING_PROP_NAMES}/]`,
    message: NO_LOADING_PROPS_MESSAGE,
  },
  {
    // An `XxxError` part takes the error it draws; every other part leaves failures to the host.
    selector: [
      'TSInterfaceDeclaration[id.name=/Props$/]:not([id.name=/Error(Content)?Props$/]) TSPropertySignature[key.name=/^(error|isError)$/]',
      'TSTypeAliasDeclaration[id.name=/Props$/]:not([id.name=/Error(Content)?Props$/]) TSPropertySignature[key.name=/^(error|isError)$/]',
    ].join(', '),
    message: NO_LOADING_PROPS_MESSAGE,
  },
];

// A hook passed through props or context still fetches inside the part. Hosts hand over values and callbacks.
const NO_HOOK_MEMBERS_MESSAGE =
  'Domain components never take hooks through props or context. The host calls its data hook and ' +
  'passes the value, or a callback returning a promise for an action.';
const noHookMemberSelector = {
  selector: 'TSPropertySignature[key.name=/^use[A-Z]/], TSMethodSignature[key.name=/^use[A-Z]/]',
  message: NO_HOOK_MEMBERS_MESSAGE,
};

// Domain files written before the rule. Each one leaves its list once its host owns its queries, loading
// and errors: these lists only shrink, never add a file to them.
// Still fetching: they call a data hook, the client or the query cache.
const LEGACY_FETCHING_FILES = [
  'src/domains/agents/agent-combobox.tsx',
  'src/domains/agents/chat/agent-chat.tsx',
  'src/domains/agents/chat/chat-provider.tsx',
  'src/domains/agents/chat/memory-sidebar/agent-memory-panel.tsx',
  'src/domains/agents/chat/memory-sidebar/agent-observational-memory.tsx',
  'src/domains/agents/chat/memory-sidebar/agent-thread-sidebar.tsx',
  'src/domains/agents/chat/memory-sidebar/memory-detail-view.tsx',
  'src/domains/agents/chat/memory-sidebar/use-memory-feature-flags.ts',
  'src/domains/agents/chat/use-agent-thread-page.ts',
  'src/domains/agents/chat/use-chat-send-handler.ts',
  'src/domains/agents/config/agent-memory-config.tsx',
  'src/domains/chat/tools/badges/agent-badge-wrapper.tsx',
  'src/domains/chat/tools/badges/background-task-metadata-dialog.tsx',
  'src/domains/chat/tools/badges/mcp-task-chip.tsx',
  'src/domains/chat/tools/badges/use-deferred-input-request.ts',
  'src/domains/chat/tools/badges/workflow-badge.tsx',
  'src/domains/chat/tools/submit-plan-tool.tsx',
  'src/domains/chat/tools/tool-call-effects.tsx',
  'src/domains/chat/tools/tool-card.tsx',
  'src/domains/connect/use-user-connect.ts',
  'src/domains/instruction-blocks/agent-cms-ref-block.tsx',
  'src/domains/instruction-blocks/block-actions.tsx',
  'src/domains/instruction-blocks/prompt-block-picker-dialog.tsx',
  'src/domains/mcps/components/mcp-app-tool-result.tsx',
  'src/domains/mcps/hooks/use-mcp-app-tool-call.ts',
  'src/domains/prompt-blocks/prompt-block-create-content.tsx',
  'src/domains/prompt-blocks/prompt-block-edit-content.tsx',
  'src/domains/prompt-blocks/prompt-block-edit-page/delete-prompt-block-action.tsx',
  'src/domains/prompt-blocks/prompt-block-edit-page/prompt-block-edit-sidebar.tsx',
  'src/domains/prompt-blocks/prompt-block-version-combobox.tsx',
  'src/domains/workflows/components/workflow-combobox.tsx',
  'src/domains/workflows/components/workflow-entity-header.tsx',
  'src/domains/workflows/components/workflow-information.tsx',
  'src/domains/workflows/components/workflows-list/workflows-list.tsx',
  'src/domains/workflows/context/use-persisted-workflow-run.ts',
  'src/domains/workflows/context/use-stream-for-run.ts',
  'src/domains/workflows/context/workflow-run-provider.tsx',
  'src/domains/workflows/runs/workflow-run-list.tsx',
  'src/domains/workspace/components/workspace-active-file.tsx',
  'src/domains/workspace/components/workspace-add-skill-dialog.tsx',
  'src/domains/workspace/components/workspace-create-directory.tsx',
  'src/domains/workspace/components/workspace-markdown-image.tsx',
  'src/domains/workspace/components/workspace-new-folder-input.tsx',
  'src/domains/workspace/components/workspace-parts.tsx',
  'src/domains/workspace/components/workspace-search.tsx',
  'src/domains/workspace/components/workspace-tree.tsx',
];
// They don't fetch, but still take loading or error flags.
const LEGACY_LOADING_PROP_FILES = [
  'src/domains/agents/agent-list/agents-compact-grid.tsx',
  'src/domains/agents/agent-list/agents-list.tsx',
  'src/domains/agents/chat/agent-thread-page.tsx',
  'src/domains/agents/chat/chat-threads.tsx',
  'src/domains/agents/chat/thread.tsx',
  'src/domains/agents/components/agent-conversation-sidebar.tsx',
  'src/domains/agents/components/agent-conversation-threads.tsx',
  'src/domains/agents/components/delete-agent-confirmation.tsx',
  'src/domains/chat/om/om-types.ts',
  'src/domains/chat/tools/badges/agent-badge.tsx',
  'src/domains/chat/tools/badges/observation-marker-details.tsx',
  'src/domains/chat/tools/mcp-input-request-tool.tsx',
  'src/domains/chat/transcript/components/MessageBubble.tsx',
  'src/domains/chat/transcript/components/SuspensionResumeForm.tsx',
  'src/domains/chat/transcript/components/ToolFactory.tsx',
  'src/domains/chat/transcript/components/session/session-surface.tsx',
  'src/domains/chat/transcript/components/slots.tsx',
  'src/domains/chat/transcript/components/transcript-entries.tsx',
  'src/domains/chat/transcript/services/transcript.ts',
  'src/domains/factory/activity/activity-field.tsx',
  'src/domains/factory/factory-boards-nav.tsx',
  'src/domains/factory/factory-sessions-nav.tsx',
  'src/domains/factory/intake/github-intake-card.tsx',
  'src/domains/factory/intake/intake-source-picker.tsx',
  'src/domains/factory/intake/provider-intake-cards.tsx',
  'src/domains/factory/sessions-nav/session-nav-row.tsx',
  'src/domains/knowledge/components/KnowledgePageExplorer.tsx',
  'src/domains/knowledge/components/KnowledgeSequenceItemParts.tsx',
  'src/domains/managed-agents/details-card/details-card-root.tsx',
  'src/domains/memory/components/memory-studio-panel.tsx',
  'src/domains/memory/components/observation-detail-view.tsx',
  'src/domains/memory/components/observational-memory-display.tsx',
  'src/domains/prompt-blocks/prompts-list/prompts-list.tsx',
  'src/domains/skills/skill-create-dialog.tsx',
  'src/domains/skills/skill-editor.tsx',
  'src/domains/skills/stored-skills-picker.tsx',
  'src/domains/workflows/context/workflow-run-context.tsx',
  'src/domains/workflows/workflow/workflow-graph.tsx',
  'src/domains/workflows/workflow/workflow-input-data.tsx',
  'src/domains/workflows/workflow/workflow-step-action-bar.tsx',
  'src/domains/workspace/components/workspace-tree-rows.ts',
];

export default defineConfig({
  extends: [rootConfig],
  jsPlugins: ['oxlint-tailwindcss', 'eslint-plugin-storybook', '@mastra/playground-ui/oxlint'],
  settings: { tailwindcss: { entryPoint: './src/index.css' } },
  ignorePatterns: ['storybook-static/**'],
  rules: {
    // Off in tests (root config), which run in Node.
    'no-restricted-imports': [
      'error',
      {
        paths: [
          {
            name: '@mastra/core/storage',
            allowTypeImports: true,
            message:
              'This entry loads server-only code into the browser bundle. Import values from a browser-safe ' +
              'entry instead: `@mastra/core/storage/dashboards`, `@mastra/core/storage/trace-query-text` or ' +
              '`@mastra/core/storage/trace-aggregate-limits`. Type imports are fine.',
          },
        ],
      },
    ],
    'playground-ui/icon-button-size': 'error',
    'playground-ui/button-icon-prop': 'error',
    'playground-ui/button-loading': 'error',
    'typescript/no-unnecessary-type-assertion': 'error',
    'typescript/no-unnecessary-template-expression': 'error',
    'typescript/no-unnecessary-type-arguments': 'error',
    'typescript/no-unnecessary-type-parameters': 'error',
    'react/only-export-components': [
      'warn',
      {
        allowConstantExport: true,
      },
    ],
    'react/rules-of-hooks': 'error',
    'react/exhaustive-deps': 'warn',
    'mastra/sentence-case-labels': 'error',
    'typescript/no-non-null-assertion': 'error',
    // Tailwind (oxlint-tailwindcss; class order is oxfmt's sortTailwindcss)
    'tailwindcss/no-conflicting-classes': [
      'error',
      {
        // transition-* sets a default duration that duration-*/ease-*/delay-* are meant to override
        allow: [['(^|:)transition(-|$)', '(^|:)(duration|ease|delay)-']],
        // "x has no effect" (e.g. overflow-hidden next to truncate): real cleanups, but ESLint never reported them
        reportRedundant: false,
      },
    ],
    'tailwindcss/enforce-negative-arbitrary-values': 'warn',
    'tailwindcss/enforce-shorthand': 'warn',
    'tailwindcss/no-unnecessary-arbitrary-value': 'warn',
  },
  overrides: [
    {
      files: ['src/**/*.{ts,tsx}'],
      rules: playgroundUiRules,
    },
    copyRuleExclusions,
    {
      // The design system styles its own parts; only its consumers are held to placement-only classNames.
      files: ['src/ds/**/*.{ts,tsx}'],
      rules: { 'playground-ui/font-mono': 'off', 'playground-ui/no-ds-class-override': 'off' },
    },
    {
      // A story is a consumer: it shows the component as callers get it.
      files: ['src/ds/**/*.stories.tsx'],
      rules: { 'playground-ui/no-ds-class-override': 'error' },
    },
    {
      // Storybook's fixtures and decorators render the components the way an app does.
      files: ['.storybook/**/*.{ts,tsx}'],
      rules: { 'playground-ui/no-ds-class-override': 'error', 'playground-ui/spacing-scale': 'error' },
    },
    {
      // Tests render components the way an assertion needs them.
      files: ['src/**/*.{test,spec}.*', 'src/**/__tests__/**'],
      rules: { 'playground-ui/no-ds-class-override': 'off' },
    },
    {
      files: ['src/domains/**/*.{ts,tsx}'],
      rules: { 'mastra/restricted-syntax': ['error', ...neverFetchSelectors] },
    },
    {
      files: [
        'src/domains/factory/card-panel/**/*.{ts,tsx}',
        'src/domains/factory/card-session/**/*.{ts,tsx}',
        'src/domains/factory/session/{thread,frame}/**/*.{ts,tsx}',
        'src/domains/factory/session/{card-description,card-overview,card-stage-bar,description-markdown,empty-thread-state,moves-graph,moves-graph-model,panel-frame,session-layout,session-panel}.{ts,tsx}',
      ],
      rules: { 'mastra/restricted-syntax': ['error', ...neverFetchSelectors, noHookMemberSelector] },
    },
    {
      // The `Chat*Context` seam is the chat engine's own state, loading and errors included.
      files: ['src/domains/factory/session/thread/chat/context/Chat*Context.ts'],
      rules: {
        'mastra/restricted-syntax': ['error', fetchingHookSelector, ...neverRequestSelectors, noHookMemberSelector],
      },
    },
    {
      // A domain's own hooks hold UI state (picks, columns, saved views) and may return loading flags,
      // but they don't fetch either. `useMetricsQueryFilters` only turns the page's picks into a window, and a hook
      // only a host calls may build on another.
      files: ['src/domains/**/hooks/**', 'src/domains/**/use-*.{ts,tsx}'],
      rules: {
        'mastra/restricted-syntax': [
          'error',
          {
            selector: fetchingHookImports('^use(?!MetricsQueryFilters$)[A-Z]', [
              ...SERVER_HOOK_MODULES,
              ...DATA_HOOK_MODULES,
            ]),
            message: NEVER_FETCH_MESSAGE,
          },
          ...neverRequestSelectors,
        ],
      },
    },
    {
      // Tests and stories play the host.
      files: [
        'src/domains/**/__tests__/**',
        'src/domains/**/*.{test,stories}.{ts,tsx}',
        // Pure helpers over records: a record's own `isError` field is data, not a loading flag.
        'src/domains/{datasets,experiments}/**/utils/**',
        // A pure field builder: `loading` turns on a filter field's suggestion spinner, a design-system state.
        'src/domains/{logs/log-filters,metrics/metrics-filters}.ts',
        // The Platform's chat engine sits behind the `Chat*Context` seam and reads its own data.
        'src/domains/factory/session/thread/managed-agent/ManagedAgentSessionProvider.tsx',
      ],
      rules: { 'mastra/restricted-syntax': 'off' },
    },
    {
      files: LEGACY_FETCHING_FILES,
      rules: { 'mastra/restricted-syntax': 'off' },
    },
    {
      files: LEGACY_LOADING_PROP_FILES,
      rules: { 'mastra/restricted-syntax': ['error', fetchingHookSelector, ...neverRequestSelectors] },
    },
    {
      files: ['src/**/*.test.*', 'src/**/*.stories.*'],
      rules: {
        'playground-ui/text-role': 'off',
        'playground-ui/txt-tone': 'off',
        'playground-ui/font-mono': 'off',
        'playground-ui/icon-size-from-parent': 'off',
      },
    },
    {
      // Test stubs aren't UI people see.
      files: ['src/**/*.test.*', 'src/**/__tests__/**'],
      rules: {
        'mastra/sentence-case-labels': 'off',
        'playground-ui/placeholder-text': 'off',
        'playground-ui/date-locale': 'off',
        'playground-ui/button-icon-prop': 'off',
      },
    },
    {
      files: ['**/*.stories.tsx'],
      rules: {
        'no-console': 'off',
        'no-unused-vars': 'off',
        'react/rules-of-hooks': 'off',
      },
    },
    // eslint-plugin-storybook's flat/recommended
    {
      files: ['**/*.stories.{ts,tsx,js,jsx,mjs,cjs}', '**/*.story.{ts,tsx,js,jsx,mjs,cjs}'],
      rules: {
        'react/rules-of-hooks': 'off',
        'storybook/await-interactions': 'error',
        'storybook/context-in-play-function': 'error',
        'storybook/default-exports': 'error',
        'storybook/hierarchy-separator': 'warn',
        'storybook/no-redundant-story-name': 'warn',
        'storybook/no-renderer-packages': 'error',
        'storybook/prefer-pascal-case': 'warn',
        'storybook/story-exports': 'error',
        'storybook/use-storybook-expect': 'error',
        'storybook/use-storybook-testing-library': 'error',
      },
    },
    {
      files: ['.storybook/main.{js,cjs,mjs,ts}'],
      rules: { 'storybook/no-uninstalled-addons': 'error' },
    },
    {
      // ESLint's Tailwind plugin only ran on .js/.jsx/.ts/.tsx files.
      files: ['**/*.{mjs,cjs}'],
      rules: {
        'tailwindcss/no-conflicting-classes': 'off',
        'tailwindcss/enforce-negative-arbitrary-values': 'off',
        'tailwindcss/enforce-shorthand': 'off',
        'tailwindcss/no-unnecessary-arbitrary-value': 'off',
      },
    },
  ],
});
