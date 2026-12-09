export type Family =
  | 'framework'
  | 'agentic-ui'
  | 'storage'
  | 'vector'
  | 'voice'
  | 'observability'
  | 'auth'
  | 'deploy'
  | 'channel'
  | 'workspace'
  | 'tool'
  | 'connect'

export type ConnectMode = 'none' | 'additive' | 'alternative' | 'only'

export type ProjectMode = 'existing' | 'new'

export const FAMILY_BY_DIRECTORY: Record<string, Family> = {
  frameworks: 'framework',
  'agentic-ui': 'agentic-ui',
  databases: 'storage',
  vectors: 'vector',
  voice: 'voice',
  observability: 'observability',
  auth: 'auth',
  deploy: 'deploy',
  channels: 'channel',
  sandboxes: 'workspace',
  'file-storage': 'workspace',
  browsers: 'workspace',
  tools: 'tool',
  crm: 'connect',
  documents: 'connect',
  'email-calendar': 'connect',
  'project-management': 'connect',
  other: 'connect',
}

/** Reads `setup_prompt: { connect: only | additive | alternative }` from frontmatter. */
export function connectMode(setupPrompt: unknown): ConnectMode {
  if (typeof setupPrompt !== 'object' || setupPrompt === null || !('connect' in setupPrompt)) return 'none'
  const { connect } = setupPrompt
  return connect === 'only' || connect === 'additive' || connect === 'alternative' ? connect : 'none'
}

/** Reads `setup_prompt: { project: new }` from frontmatter, for guides that create their own Mastra project. */
export function projectMode(setupPrompt: unknown): ProjectMode {
  if (typeof setupPrompt !== 'object' || setupPrompt === null || !('project' in setupPrompt)) return 'existing'
  return setupPrompt.project === 'new' ? 'new' : 'existing'
}

/** Returns the directory segment after `/integrations/`, or `null` for the root. */
export function integrationDirectory(permalink: string): string | null {
  const segments = permalink.split('/').filter(Boolean)
  if (segments[0] !== 'integrations' || segments.length < 3) return null
  return segments[1]
}

export function familyFor(permalink: string, mode: ConnectMode): Family | null {
  const directory = integrationDirectory(permalink)
  if (directory === null) return null
  const family = FAMILY_BY_DIRECTORY[directory]
  if (!family) return null
  return mode === 'only' ? 'connect' : family
}

export function productName(title: string): string {
  return title.split(' | ')[0].trim()
}

export function shouldRender({ setupPrompt, family }: { setupPrompt: unknown; family: Family | null }): boolean {
  return setupPrompt !== false && family !== null
}
