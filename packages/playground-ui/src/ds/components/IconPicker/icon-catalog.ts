import type { ComponentType } from 'react';
import type { IconName } from './lib/icon-appearance';
import type { CentralIconProps } from '@/ds/icons/central/create-central-icon';
import { IconAgents } from '@/ds/icons/central/IconAgents';
import { IconArchive } from '@/ds/icons/central/IconArchive';
import { IconBell2 } from '@/ds/icons/central/IconBell2';
import { IconBook } from '@/ds/icons/central/IconBook';
import { IconBox } from '@/ds/icons/central/IconBox';
import { IconBrain } from '@/ds/icons/central/IconBrain';
import { IconBranch } from '@/ds/icons/central/IconBranch';
import { IconBug } from '@/ds/icons/central/IconBug';
import { IconBuildings } from '@/ds/icons/central/IconBuildings';
import { IconCalendar1 } from '@/ds/icons/central/IconCalendar1';
import { IconChart3 } from '@/ds/icons/central/IconChart3';
import { IconChatBubble7 } from '@/ds/icons/central/IconChatBubble7';
import { IconChatBubbles } from '@/ds/icons/central/IconChatBubbles';
import { IconChecklist } from '@/ds/icons/central/IconChecklist';
import { IconChip } from '@/ds/icons/central/IconChip';
import { IconClock } from '@/ds/icons/central/IconClock';
import { IconCloud } from '@/ds/icons/central/IconCloud';
import { IconCodeBrackets } from '@/ds/icons/central/IconCodeBrackets';
import { IconCoins } from '@/ds/icons/central/IconCoins';
import { IconCompassRound } from '@/ds/icons/central/IconCompassRound';
import { IconFire2 } from '@/ds/icons/central/IconFire2';
import { IconFlag2 } from '@/ds/icons/central/IconFlag2';
import { IconFolder1 } from '@/ds/icons/central/IconFolder1';
import { IconGauge } from '@/ds/icons/central/IconGauge';
import { IconGift1 } from '@/ds/icons/central/IconGift1';
import { IconGlobe } from '@/ds/icons/central/IconGlobe';
import { IconGraduateCap } from '@/ds/icons/central/IconGraduateCap';
import { IconHammer } from '@/ds/icons/central/IconHammer';
import { IconHashtag } from '@/ds/icons/central/IconHashtag';
import { IconHome } from '@/ds/icons/central/IconHome';
import { IconInboxEmpty } from '@/ds/icons/central/IconInboxEmpty';
import { IconKanbanView } from '@/ds/icons/central/IconKanbanView';
import { IconKey2 } from '@/ds/icons/central/IconKey2';
import { IconLab } from '@/ds/icons/central/IconLab';
import { IconLaw } from '@/ds/icons/central/IconLaw';
import { IconLayersThree } from '@/ds/icons/central/IconLayersThree';
import { IconLightBulbSimple } from '@/ds/icons/central/IconLightBulbSimple';
import { IconLock } from '@/ds/icons/central/IconLock';
import { IconMagicWand } from '@/ds/icons/central/IconMagicWand';
import { IconMapPin } from '@/ds/icons/central/IconMapPin';
import { IconPackage } from '@/ds/icons/central/IconPackage';
import { IconPullRequest } from '@/ds/icons/central/IconPullRequest';
import { IconPuzzle } from '@/ds/icons/central/IconPuzzle';
import { IconRadar } from '@/ds/icons/central/IconRadar';
import { IconRobot } from '@/ds/icons/central/IconRobot';
import { IconRocket } from '@/ds/icons/central/IconRocket';
import { IconScript } from '@/ds/icons/central/IconScript';
import { IconServer } from '@/ds/icons/central/IconServer';
import { IconShield } from '@/ds/icons/central/IconShield';
import { IconSiren } from '@/ds/icons/central/IconSiren';
import { IconSparklesTwo } from '@/ds/icons/central/IconSparklesTwo';
import { IconStar } from '@/ds/icons/central/IconStar';
import { IconTarget } from '@/ds/icons/central/IconTarget';
import { IconTicket } from '@/ds/icons/central/IconTicket';
import { IconTrophy } from '@/ds/icons/central/IconTrophy';
import { IconUser } from '@/ds/icons/central/IconUser';
import { IconUserDuo } from '@/ds/icons/central/IconUserDuo';
import { IconWallet3 } from '@/ds/icons/central/IconWallet3';
import { IconWebhooks } from '@/ds/icons/central/IconWebhooks';
import { IconZap } from '@/ds/icons/central/IconZap';

export interface IconCatalogEntry {
  label: string;
  keywords: readonly string[];
  Glyph: ComponentType<CentralIconProps>;
}

// The only place a slug meets a glyph. Swapping a glyph keeps its slug, so
// stored values pick up the new drawing without a migration.
export const ICON_CATALOG = {
  agents: { label: 'Agents', keywords: ['ai', 'assistant', 'team'], Glyph: IconAgents },
  archive: { label: 'Archive', keywords: ['storage', 'old', 'box'], Glyph: IconArchive },
  bell: { label: 'Bell', keywords: ['notification', 'alert', 'reminder'], Glyph: IconBell2 },
  book: { label: 'Book', keywords: ['docs', 'read', 'guide', 'knowledge'], Glyph: IconBook },
  bot: { label: 'Bot', keywords: ['robot', 'agent', 'ai', 'automation'], Glyph: IconRobot },
  box: { label: 'Box', keywords: ['container', 'storage'], Glyph: IconBox },
  brain: { label: 'Brain', keywords: ['memory', 'think', 'mind', 'ai'], Glyph: IconBrain },
  branch: { label: 'Branch', keywords: ['git', 'fork', 'version'], Glyph: IconBranch },
  bug: { label: 'Bug', keywords: ['issue', 'error', 'defect'], Glyph: IconBug },
  buildings: { label: 'Buildings', keywords: ['company', 'organization', 'office'], Glyph: IconBuildings },
  calendar: { label: 'Calendar', keywords: ['date', 'schedule', 'event'], Glyph: IconCalendar1 },
  chart: { label: 'Chart', keywords: ['metrics', 'analytics', 'graph', 'stats'], Glyph: IconChart3 },
  chat: { label: 'Chat', keywords: ['message', 'conversation', 'comment'], Glyph: IconChatBubble7 },
  checklist: { label: 'Checklist', keywords: ['tasks', 'todo', 'list'], Glyph: IconChecklist },
  chip: { label: 'Chip', keywords: ['processor', 'hardware', 'model'], Glyph: IconChip },
  clock: { label: 'Clock', keywords: ['time', 'schedule', 'cron'], Glyph: IconClock },
  cloud: { label: 'Cloud', keywords: ['hosting', 'deploy', 'server'], Glyph: IconCloud },
  code: { label: 'Code', keywords: ['developer', 'programming', 'brackets'], Glyph: IconCodeBrackets },
  coins: { label: 'Coins', keywords: ['money', 'cost', 'tokens', 'billing'], Glyph: IconCoins },
  compass: { label: 'Compass', keywords: ['explore', 'navigate', 'direction'], Glyph: IconCompassRound },
  fire: { label: 'Fire', keywords: ['hot', 'urgent', 'incident'], Glyph: IconFire2 },
  flag: { label: 'Flag', keywords: ['milestone', 'report', 'feature flag'], Glyph: IconFlag2 },
  folder: { label: 'Folder', keywords: ['files', 'directory', 'project'], Glyph: IconFolder1 },
  gauge: { label: 'Gauge', keywords: ['speed', 'performance', 'meter'], Glyph: IconGauge },
  gift: { label: 'Gift', keywords: ['present', 'reward', 'release'], Glyph: IconGift1 },
  globe: { label: 'Globe', keywords: ['web', 'world', 'internet', 'public'], Glyph: IconGlobe },
  'graduate-cap': { label: 'Graduate cap', keywords: ['learn', 'education', 'training'], Glyph: IconGraduateCap },
  hammer: { label: 'Hammer', keywords: ['build', 'tool', 'fix'], Glyph: IconHammer },
  hash: { label: 'Hash', keywords: ['number', 'count', 'channel', 'hashtag'], Glyph: IconHashtag },
  home: { label: 'Home', keywords: ['house', 'start', 'main'], Glyph: IconHome },
  inbox: { label: 'Inbox', keywords: ['mail', 'intake', 'queue'], Glyph: IconInboxEmpty },
  kanban: { label: 'Kanban', keywords: ['board', 'columns', 'workflow'], Glyph: IconKanbanView },
  key: { label: 'Key', keywords: ['secret', 'auth', 'access', 'password'], Glyph: IconKey2 },
  lab: { label: 'Lab', keywords: ['experiment', 'test', 'science', 'flask'], Glyph: IconLab },
  law: { label: 'Law', keywords: ['legal', 'policy', 'compliance', 'scale'], Glyph: IconLaw },
  layers: { label: 'Layers', keywords: ['stack', 'levels', 'design'], Glyph: IconLayersThree },
  lightbulb: { label: 'Lightbulb', keywords: ['idea', 'tip', 'insight'], Glyph: IconLightBulbSimple },
  lock: { label: 'Lock', keywords: ['security', 'private', 'locked'], Glyph: IconLock },
  'magic-wand': { label: 'Magic wand', keywords: ['magic', 'generate', 'auto', 'ai'], Glyph: IconMagicWand },
  'map-pin': { label: 'Map pin', keywords: ['location', 'place', 'region'], Glyph: IconMapPin },
  package: { label: 'Package', keywords: ['release', 'bundle', 'npm', 'shipping'], Glyph: IconPackage },
  'pull-request': { label: 'Pull request', keywords: ['git', 'pr', 'review', 'merge'], Glyph: IconPullRequest },
  puzzle: { label: 'Puzzle', keywords: ['plugin', 'integration', 'extension'], Glyph: IconPuzzle },
  radar: { label: 'Radar', keywords: ['monitor', 'scan', 'detect'], Glyph: IconRadar },
  rocket: { label: 'Rocket', keywords: ['launch', 'deploy', 'ship', 'fast'], Glyph: IconRocket },
  script: { label: 'Script', keywords: ['document', 'prompt', 'scroll'], Glyph: IconScript },
  server: { label: 'Server', keywords: ['backend', 'infrastructure', 'host'], Glyph: IconServer },
  shield: { label: 'Shield', keywords: ['security', 'guard', 'protect'], Glyph: IconShield },
  siren: { label: 'Siren', keywords: ['alert', 'incident', 'emergency'], Glyph: IconSiren },
  sparkles: { label: 'Sparkles', keywords: ['ai', 'new', 'magic', 'shine'], Glyph: IconSparklesTwo },
  star: { label: 'Star', keywords: ['favorite', 'rating', 'important'], Glyph: IconStar },
  target: { label: 'Target', keywords: ['goal', 'aim', 'focus'], Glyph: IconTarget },
  threads: { label: 'Threads', keywords: ['conversations', 'messages', 'chat'], Glyph: IconChatBubbles },
  ticket: { label: 'Ticket', keywords: ['issue', 'support', 'request'], Glyph: IconTicket },
  trophy: { label: 'Trophy', keywords: ['win', 'award', 'achievement'], Glyph: IconTrophy },
  user: { label: 'User', keywords: ['person', 'profile', 'account'], Glyph: IconUser },
  users: { label: 'Users', keywords: ['people', 'team', 'group'], Glyph: IconUserDuo },
  wallet: { label: 'Wallet', keywords: ['money', 'billing', 'payment'], Glyph: IconWallet3 },
  webhook: { label: 'Webhook', keywords: ['integration', 'event', 'callback'], Glyph: IconWebhooks },
  zap: { label: 'Zap', keywords: ['lightning', 'fast', 'trigger', 'power'], Glyph: IconZap },
} satisfies Record<IconName, IconCatalogEntry>;
