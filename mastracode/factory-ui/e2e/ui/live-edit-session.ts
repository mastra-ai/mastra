import type { AgentControllerEvent } from '@mastra/client-js';
import { http, HttpResponse } from 'msw';

import type {
  WorkspaceChange,
  WorkspaceChangePatches,
  WorkspaceChanges,
  WorkspaceFile,
  WorkspaceTreeEntry,
  WorkspaceTreeListing,
} from '../../src/api/types';
import { builtinBoardCatalog } from './board-catalog';
import { HEAVY } from './heavy-session';

const ROOT = '/workspace';

export const EDITED_FILE = 'mastra/packages/react/src/use-chat.ts';
const ADDED_FILE = 'mastra/packages/react/src/partial-object.ts';

const REPOSITORIES = ['mastra', 'docs', 'infra'];

const FILES = [
  'mastra/docs/README.md',
  'mastra/examples/README.md',
  'mastra/packages/core/index.ts',
  'mastra/packages/memory/index.ts',
  'mastra/packages/react/src/agent/index.ts',
  'mastra/packages/react/src/stream/use-stream.ts',
  'mastra/packages/react/src/index.ts',
  ADDED_FILE,
  'mastra/packages/react/src/types.ts',
  'mastra/packages/react/src/use-chat.test.ts',
  EDITED_FILE,
  'mastra/packages/server/index.ts',
  'mastra/package.json',
  'docs/README.md',
  'infra/README.md',
];

export const REMOVED = `        if (chunk.type !== 'object-result') return;
        setObject(chunk.object as T);
        onFinish?.(chunk.object as T);`;

export const TYPED = `        if (chunk.type === 'object') {
          setPartialObject(reader.current.read(chunk));
          return;
        }
        if (chunk.type !== 'object-result') return;
        const result = schema?.parse(chunk.object) ?? (chunk.object as T);
        setObject(result);
        onFinish?.(result);`;

const BRANCH_LINES = {
  imports: `import { createPartialReader } from './partial-object';
import type { DeepPartial } from './partial-object';`,
  state: `  const [partialObject, setPartialObject] =
    useState<DeepPartial<T>>();
  const reader = useRef(createPartialReader<T>());`,
};

const useChat = (body: string) => `import { useCallback, useRef, useState } from 'react';
import { useStream } from '../stream/use-stream';
import type { StreamChunk } from '../types';
${BRANCH_LINES.imports}
import type { ZodType } from 'zod';

export interface UseChatOptions<T> {
  agentId: string;
  schema?: ZodType<T>;
  onFinish?: (object: T) => void;
}

export function useChat<T>(options: UseChatOptions<T>) {
  const { agentId, schema, onFinish } = options;
  const [object, setObject] = useState<T>();
${BRANCH_LINES.state}

  const onChunk = useCallback(
    (chunk: StreamChunk) => {
${body}
    },
    [onFinish],
  );

  const stream = useStream({ agentId, onChunk });

  return { ...stream, object };
}
`;

const CONTEXT = {
  imports: ` import { useStream } from '../stream/use-stream';\n import type { StreamChunk } from '../types';`,
  state: `   const { agentId, schema, onFinish } = options;\n   const [object, setObject] = useState<T>();`,
};

const plus = (lines: string) => lines.replace(/^/gm, '+');

const PATCHES: Record<string, string> = {
  [EDITED_FILE]: `diff --git a/packages/react/src/use-chat.ts b/packages/react/src/use-chat.ts
index 1234567..abcdef0 100644
--- a/packages/react/src/use-chat.ts
+++ b/packages/react/src/use-chat.ts
@@ -2,3 +2,5 @@
${CONTEXT.imports}
${plus(BRANCH_LINES.imports)}
 import type { ZodType } from 'zod';
@@ -13,3 +15,6 @@
${CONTEXT.state}
${plus(BRANCH_LINES.state)}
 
`,
  [ADDED_FILE]: `diff --git a/packages/react/src/partial-object.ts b/packages/react/src/partial-object.ts
new file mode 100644
--- /dev/null
+++ b/packages/react/src/partial-object.ts
@@ -0,0 +1,34 @@
${plus(Array.from({ length: 34 }, (_, at) => `export const partial${at} = ${at};`).join('\n'))}
`,
};

const CHANGES: WorkspaceChange[] = [
  { path: ADDED_FILE, status: 'added', additions: 34, deletions: 0 },
  { path: EDITED_FILE, status: 'modified', additions: 5, deletions: 0 },
];

function changes(): WorkspaceChanges {
  const totals = { additions: 39, deletions: 0 };
  return {
    workspacePath: HEAVY.sessionId,
    available: true,
    changes: CHANGES,
    ...totals,
    repositories: REPOSITORIES.map(name => ({
      slug: `mastra-ai/${name}`,
      prefix: `${name}/`,
      available: true,
      ...(name === 'mastra' ? { changes: CHANGES, ...totals } : { changes: [], additions: 0, deletions: 0 }),
    })),
  };
}

function listing(path: string): WorkspaceTreeListing {
  const prefix = path ? `${path}/` : '';
  const entries = new Map<string, WorkspaceTreeEntry>();
  for (const file of FILES) {
    if (!file.startsWith(prefix)) continue;
    const [name = '', ...rest] = file.slice(prefix.length).split('/');
    entries.set(name, {
      name,
      path: `${prefix}${name}`,
      type: rest.length ? 'directory' : 'file',
      ...(path ? {} : { repository: `mastra-ai/${name}` }),
    });
  }
  return {
    workspacePath: HEAVY.sessionId,
    path,
    rootPath: ROOT,
    available: true,
    entries: [...entries.values()],
  };
}

/** Three checkouts, two files changed on the branch, and an agent about to edit one of them, whose old text `replaced` stands for. */
export function liveEditSession({ replaced = REMOVED }: { replaced?: string } = {}) {
  const content = useChat(replaced);
  return [
    http.get('*/web/factory/projects/:id/boards', () =>
      HttpResponse.json({ ...builtinBoardCatalog, agents: [{ id: 'code', name: 'Code agent' }] }),
    ),
    http.get('*/web/workspace/changes', () => HttpResponse.json(changes())),
    http.get('*/web/workspace/changes/patches', () =>
      HttpResponse.json({
        ...changes(),
        scope: 'branch',
        patches: PATCHES,
        omittedPatches: {},
      } satisfies WorkspaceChangePatches),
    ),
    http.get('*/web/workspace/tree', ({ request }) =>
      HttpResponse.json(listing(new URL(request.url).searchParams.get('path') ?? '')),
    ),
    http.get('*/web/workspace/files', () =>
      HttpResponse.json({ workspacePath: HEAVY.sessionId, available: true, paths: FILES, truncated: false }),
    ),
    http.get('*/web/workspace/file', ({ request }) => {
      const path = new URL(request.url).searchParams.get('path') ?? '';
      const text = path === EDITED_FILE ? content : `export const name = '${path}';\n`;
      return HttpResponse.json({
        workspacePath: HEAVY.sessionId,
        path,
        name: path.split('/').at(-1) ?? path,
        size: text.length,
        updatedAt: '2026-11-13T18:00:00.000Z',
        contentType: 'text',
        content: text,
      } satisfies WorkspaceFile);
    }),
  ];
}

const EDIT_CALL = 'call-edit';

/** The run up to its edit: the question, a word on it, and the edit's arguments as far as `typed` of the new text. */
export function editEvents(typed: string): AgentControllerEvent[] {
  const args = JSON.stringify({ path: `${ROOT}/${EDITED_FILE}`, old_string: REMOVED, new_string: typed });
  return [
    { type: 'agent_start' },
    {
      type: 'message_start',
      message: {
        id: 'assistant-1',
        role: 'assistant',
        createdAt: new Date('2026-11-13T18:00:00.000Z'),
        content: {
          format: 2,
          parts: [{ type: 'text', text: 'The reader keeps the last valid partial. Now I’ll wire it into the hook.' }],
        },
      },
    },
    { type: 'tool_input_start', toolCallId: EDIT_CALL, toolName: 'string_replace_lsp' },
    { type: 'tool_input_delta', toolCallId: EDIT_CALL, argsTextDelta: args.slice(0, -2) },
  ];
}

/** More of the new text, as the model writes it. */
export function typeMore(text: string): AgentControllerEvent {
  return { type: 'tool_input_delta', toolCallId: EDIT_CALL, argsTextDelta: JSON.stringify(text).slice(1, -1) };
}

/** The edit's call, from its last argument to its result: `typed` is in the file from here on. */
export function editLands(typed: string): AgentControllerEvent[] {
  const args = { path: `${ROOT}/${EDITED_FILE}`, old_string: REMOVED, new_string: typed };
  return [
    { type: 'tool_input_end', toolCallId: EDIT_CALL },
    { type: 'tool_start', toolCallId: EDIT_CALL, toolName: 'string_replace_lsp', args },
    { type: 'tool_end', toolCallId: EDIT_CALL, result: 'Replaced 1 occurrence', isError: false },
  ];
}
