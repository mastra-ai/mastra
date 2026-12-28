/** What the Workstation hands the Mastra Code it starts, in the environment rather than the command line. */
export const MASTRA_CODE_ENV = {
  /** Marks the process as the Workstation's Mastra Code. */
  marker: 'MASTRA_WORKSTATION_MASTRA_CODE',
  projectId: 'MASTRA_WORKSTATION_PROJECT_ID',
  resourceId: 'MASTRA_WORKSTATION_RESOURCE_ID',
  /** The organization the Workstation has open, which may differ from the saved login's. */
  organizationId: 'MASTRA_WORKSTATION_ORGANIZATION_ID',
} as const;

/** Where the Workstation that started this process works, or undefined when it didn't start this process. */
export interface MastraCodeLaunchContext {
  projectId: string;
  resourceId?: string;
  organizationId?: string;
}

/**
 * Reads, and removes from `env`, what the Workstation handed the process it started to run Mastra
 * Code. Undefined when the Workstation didn't start this process.
 */
export function takeMastraCodeLaunch(env: NodeJS.ProcessEnv = process.env): MastraCodeLaunchContext | undefined {
  if (env[MASTRA_CODE_ENV.marker] !== '1') return undefined;
  const projectId = env[MASTRA_CODE_ENV.projectId];
  const resourceId = env[MASTRA_CODE_ENV.resourceId];
  const organizationId = env[MASTRA_CODE_ENV.organizationId];
  // Mastra Code's own tools run commands; they don't need to see these.
  for (const key of Object.values(MASTRA_CODE_ENV)) delete env[key];
  if (!projectId) return undefined;
  return {
    projectId,
    ...(resourceId ? { resourceId } : {}),
    ...(organizationId ? { organizationId } : {}),
  };
}

/**
 * Files Mastra Code's threads, and the memory it keeps per resource, under the Workstation's project
 * instead of the directory, so each project has its own: Mastra Code reads its resource id from
 * `MASTRA_RESOURCE_ID` before anything else.
 */
export function useProjectThreads(projectId: string, env: NodeJS.ProcessEnv = process.env): string {
  const resourceId = `workstation-${projectId}`;
  env.MASTRA_RESOURCE_ID = resourceId;
  return resourceId;
}
