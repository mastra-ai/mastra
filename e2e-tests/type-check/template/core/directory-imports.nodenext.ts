import { MemorySessionProvider } from '@mastra/core/auth';
import type { BackgroundTaskManager } from '@mastra/core/background-tasks';
import { taskWriteTool } from '@mastra/core/tools';
import type { ServerRoutes } from '@mastra/server/server-adapter';

// Declarations that import `'.'`, `'..'` or an extensionless inline `import("./x")` resolve under bundler
// resolution but not NodeNext, where the types silently become any (#33178).

const sessions = new MemorySessionProvider();
const session = await sessions.createSession('user-1');
// @ts-expect-error Session from a `'..'` import must not degrade to any.
const sessionId: number = session.id;

declare const tasks: BackgroundTaskManager;
// @ts-expect-error __registerMastra takes a Mastra from a `'..'` import, not anything.
tasks.__registerMastra('not a Mastra instance');

// @ts-expect-error The inferred tool type is emitted as an inline `import("..")`.
const toolId: number = taskWriteTool.id;

type SystemPackagesRoute = Extract<ServerRoutes[number], { path: '/system/packages' }>;
type SystemPackagesContext = Parameters<SystemPackagesRoute['handler']>[0];
// @ts-expect-error The handler context is emitted as an inline `import(".")` in the route declaration.
const context: SystemPackagesContext = 'not a server context';

export { context, sessionId, toolId };
