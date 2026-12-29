import { lazy } from 'react';
import type { ComponentType } from 'react';
import { DisconnectedScene } from './disconnected-scene';
import { LockedScene } from './locked-scene';
import { NotAMemberScene } from './not-a-member-scene';
import { RateLimitedScene } from './rate-limited-scene';
import type { Scene, SceneProps } from './scene-style';
import { ServerErrorScene } from './server-error-scene';

/**
 * A drawing downloaded the first time it's shown, so using one doesn't ship them all. The art is
 * decoration, so a download that fails leaves its space empty instead of failing the page.
 */
const scene = (load: () => Promise<ComponentType<SceneProps>>) =>
  lazy(() =>
    load().then(
      Scene => ({ default: Scene }),
      () => ({ default: NoDrawing }),
    ),
  );

const NoDrawing = () => null;

export type EmptyStateArtName =
  | 'knowledge'
  | 'workspaces'
  | 'filesystems'
  | 'sandboxes'
  | 'vault'
  | 'secrets'
  | 'environments'
  | 'upgrade'
  | 'memory'
  | 'api-keys'
  | 'connect'
  | 'databases'
  | 'alerts'
  | 'deploys'
  | 'traces'
  | 'gateway'
  | 'byok'
  | 'projects'
  | 'workers'
  | 'importers'
  | 'env-vars'
  | 'widgets'
  | 'destinations'
  | 'license'
  | 'logs'
  | 'gateway-threads'
  | 'models'
  | 'requests'
  | 'no-charges'
  | 'disconnected'
  | 'locked'
  | 'rate-limited'
  | 'server-error'
  | 'not-a-member'
  | 'prompts'
  | 'agents'
  | 'skills'
  | 'scorers'
  | 'datasets'
  | 'experiments'
  | 'schedules'
  | 'factory'
  | 'browsers';

// The drawings for failed requests are always here: a page that can't reach the server can't download one.
export const sceneByName: Record<EmptyStateArtName, Scene> = {
  knowledge: {
    Scene: scene(() => import('./knowledge-scene').then(m => m.KnowledgeScene)),
    viewBox: '-39.4 -86.1 94.4 134.8',
    width: 105.7,
    height: 151,
    hue: 'purple',
  },
  workspaces: {
    Scene: scene(() => import('./workspaces-scene').then(m => m.WorkspacesScene)),
    viewBox: '-46.4 -83.4 135.3 149.2',
    width: 151.5,
    height: 167.1,
    hue: 'blue',
  },
  filesystems: {
    Scene: scene(() => import('./filesystems-scene').then(m => m.FilesystemsScene)),
    viewBox: '-25.2 -42.1 66.4 77.1',
    width: 74.4,
    height: 86.4,
    hue: 'blue',
  },
  sandboxes: {
    Scene: scene(() => import('./sandboxes-scene').then(m => m.SandboxesScene)),
    viewBox: '-70.8 -32.5 140.2 102.6',
    width: 157,
    height: 114.9,
    hue: 'yellow',
  },
  vault: {
    Scene: scene(() => import('./vault-scene').then(m => m.VaultScene)),
    viewBox: '-31.2 -53.9 106.2 104.2',
    width: 118.9,
    height: 116.7,
    hue: 'yellow',
  },
  secrets: {
    Scene: scene(() => import('./secrets-scene').then(m => m.SecretsScene)),
    viewBox: '-12.2 -29.6 63.8 58.3',
    width: 71.5,
    height: 65.3,
    hue: 'green',
  },
  environments: {
    Scene: scene(() => import('./environments-scene').then(m => m.EnvironmentsScene)),
    viewBox: '-39.4 -88.7 85.7 133',
    width: 96,
    height: 149,
    hue: 'green',
  },
  upgrade: {
    Scene: scene(() => import('./upgrade-scene').then(m => m.UpgradeScene)),
    viewBox: '-76.5 -116.5 137.4 185.5',
    width: 153.9,
    height: 207.8,
    hue: 'pink',
  },
  memory: {
    Scene: scene(() => import('./memory-scene').then(m => m.MemoryScene)),
    viewBox: '-18.7 -58.5 68.2 93.9',
    width: 76.4,
    height: 105.2,
    hue: 'orange',
  },
  'api-keys': {
    Scene: scene(() => import('./api-keys-scene').then(m => m.ApiKeysScene)),
    viewBox: '-22.5 -75.9 70.8 109.9',
    width: 79.3,
    height: 123.1,
    hue: 'yellow',
  },
  connect: {
    Scene: scene(() => import('./connect-scene').then(m => m.ConnectScene)),
    viewBox: '-34.5 -60.8 82.7 101.7',
    width: 92.6,
    height: 113.9,
    hue: 'blue',
  },
  databases: {
    Scene: scene(() => import('./databases-scene').then(m => m.DatabasesScene)),
    viewBox: '-40.7 -47.8 66.8 111.8',
    width: 74.8,
    height: 125.2,
    hue: 'green',
  },
  alerts: {
    Scene: scene(() => import('./alerts-scene').then(m => m.AlertsScene)),
    viewBox: '-16.3 -70.5 56.4 92.5',
    width: 63.2,
    height: 103.6,
    hue: 'orange',
  },
  deploys: {
    Scene: scene(() => import('./deploys-scene').then(m => m.DeploysScene)),
    viewBox: '-97.7 -63.5 137.1 134',
    width: 153.6,
    height: 150.1,
    hue: 'purple',
  },
  traces: {
    Scene: scene(() => import('./traces-scene').then(m => m.TracesScene)),
    viewBox: '-39.4 -54.8 110 107.3',
    width: 123.2,
    height: 120.2,
    hue: 'pink',
  },
  gateway: {
    Scene: scene(() => import('./gateway-scene').then(m => m.GatewayScene)),
    viewBox: '-50 -34.9 131.2 77.6',
    width: 146.9,
    height: 86.9,
    hue: 'blue',
  },
  byok: {
    Scene: scene(() => import('./byok-scene').then(m => m.ByokScene)),
    viewBox: '-30.5 -59 70.6 96.5',
    width: 79.1,
    height: 108.1,
    hue: 'yellow',
  },
  projects: {
    Scene: scene(() => import('./projects-scene').then(m => m.ProjectsScene)),
    viewBox: '-37.7 -63.7 77.6 106.3',
    width: 86.9,
    height: 119.1,
    hue: 'orange',
  },
  workers: {
    Scene: scene(() => import('./workers-scene').then(m => m.WorkersScene)),
    viewBox: '-90.6 -43.1 124.7 107.5',
    width: 139.7,
    height: 120.4,
    hue: 'yellow',
  },
  importers: {
    Scene: scene(() => import('./importers-scene').then(m => m.ImportersScene)),
    viewBox: '-39.4 -95.9 98.2 135.7',
    width: 110,
    height: 152,
    hue: 'purple',
  },
  'env-vars': {
    Scene: scene(() => import('./env-vars-scene').then(m => m.EnvVarsScene)),
    viewBox: '-16.6 -68.3 61.6 99',
    width: 69,
    height: 110.9,
    hue: 'green',
  },
  widgets: {
    Scene: scene(() => import('./widgets-scene').then(m => m.WidgetsScene)),
    viewBox: '-11.1 -67.2 66.4 93.7',
    width: 74.4,
    height: 104.9,
    hue: 'blue',
  },
  destinations: {
    Scene: scene(() => import('./destinations-scene').then(m => m.DestinationsScene)),
    viewBox: '-39 -69.3 57.1 115',
    width: 64,
    height: 128.8,
    hue: 'orange',
  },
  license: {
    Scene: scene(() => import('./license-scene').then(m => m.LicenseScene)),
    viewBox: '-32.3 -59.2 88.2 103.3',
    width: 98.8,
    height: 115.7,
    hue: 'yellow',
  },
  logs: {
    Scene: scene(() => import('./logs-scene').then(m => m.LogsScene)),
    viewBox: '-32.3 -15.5 92.9 64',
    width: 104,
    height: 71.7,
    hue: 'pink',
  },
  'gateway-threads': {
    Scene: scene(() => import('./gateway-threads-scene').then(m => m.GatewayThreadsScene)),
    viewBox: '-50 -34.9 131.2 77.6',
    width: 146.9,
    height: 86.9,
    hue: 'blue',
  },
  models: {
    Scene: scene(() => import('./models-scene').then(m => m.ModelsScene)),
    viewBox: '-44.7 -58.9 130 108.2',
    width: 145.6,
    height: 121.2,
    hue: 'purple',
  },
  requests: {
    Scene: scene(() => import('./requests-scene').then(m => m.RequestsScene)),
    viewBox: '-40.3 -18.6 87.1 55.9',
    width: 97.6,
    height: 62.6,
    hue: 'blue',
  },
  'no-charges': {
    Scene: scene(() => import('./no-charges-scene').then(m => m.NoChargesScene)),
    viewBox: '-33.2 -33 80 67',
    width: 89.6,
    height: 75,
    hue: 'green',
  },
  disconnected: {
    Scene: DisconnectedScene,
    viewBox: '-41.1 -43.3 79.1 72.1',
    width: 88.6,
    height: 80.8,
    hue: 'orange',
  },
  locked: { Scene: LockedScene, viewBox: '-20.2 -49.4 63.7 73.6', width: 71.3, height: 82.4, hue: 'yellow' },
  'rate-limited': { Scene: RateLimitedScene, viewBox: '-23.4 -44.9 53.3 72.5', width: 59.7, height: 81.2, hue: 'pink' },
  'server-error': {
    Scene: ServerErrorScene,
    viewBox: '-39.5 -23.8 98.9 66.1',
    width: 110.8,
    height: 74,
    hue: 'purple',
  },
  'not-a-member': {
    Scene: NotAMemberScene,
    viewBox: '-20.9 -41.8 73.9 71.8',
    width: 82.8,
    height: 80.4,
    hue: 'orange',
  },
  prompts: {
    Scene: scene(() => import('./prompts-scene').then(m => m.PromptsScene)),
    viewBox: '-27 -62.3 80.4 97',
    width: 90,
    height: 108.6,
    hue: 'pink',
  },
  agents: {
    Scene: scene(() => import('./agents-scene').then(m => m.AgentsScene)),
    viewBox: '-10.2 -34 43.9 55.4',
    width: 49.2,
    height: 62,
    hue: 'purple',
  },
  skills: {
    Scene: scene(() => import('./skills-scene').then(m => m.SkillsScene)),
    viewBox: '-23.4 -34.3 72.2 68.4',
    width: 80.9,
    height: 76.6,
    hue: 'yellow',
  },
  scorers: {
    Scene: scene(() => import('./scorers-scene').then(m => m.ScorersScene)),
    viewBox: '-16.4 -44.1 63.4 74.5',
    width: 71,
    height: 83.4,
    hue: 'green',
  },
  datasets: {
    Scene: scene(() => import('./datasets-scene').then(m => m.DatasetsScene)),
    viewBox: '-25.2 -22 75.8 59',
    width: 84.9,
    height: 66.1,
    hue: 'blue',
  },
  experiments: {
    Scene: scene(() => import('./experiments-scene').then(m => m.ExperimentsScene)),
    viewBox: '-13.7 -64.4 61.6 97',
    width: 69,
    height: 108.6,
    hue: 'green',
  },
  schedules: {
    Scene: scene(() => import('./schedules-scene').then(m => m.SchedulesScene)),
    viewBox: '-6.7 -50.8 57.3 78.4',
    width: 64.2,
    height: 87.8,
    hue: 'orange',
  },
  factory: {
    Scene: scene(() => import('./factory-scene').then(m => m.FactoryScene)),
    viewBox: '-175.5 -135.1 322.4 217.4',
    width: 361.1,
    height: 243.5,
    hue: 'orange',
  },
  browsers: {
    Scene: scene(() => import('./browsers-scene').then(m => m.BrowsersScene)),
    viewBox: '-8.4 -59.2 62.5 84.4',
    width: 70,
    height: 94.5,
    hue: 'blue',
  },
};
