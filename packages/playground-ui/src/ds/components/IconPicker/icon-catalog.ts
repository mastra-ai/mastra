import type { IconName } from '@internal/icons';
import type { ComponentType } from 'react';
import { BurstIcon } from '@/ds/icons/BurstIcon';
import type { CentralIconProps } from '@/ds/icons/central/create-central-icon';
import { IconAgents } from '@/ds/icons/central/IconAgents';
import { IconArchive } from '@/ds/icons/central/IconArchive';
import { IconAudio } from '@/ds/icons/central/IconAudio';
import { IconBasket1 } from '@/ds/icons/central/IconBasket1';
import { IconBell2 } from '@/ds/icons/central/IconBell2';
import { IconBlocks } from '@/ds/icons/central/IconBlocks';
import { IconBook } from '@/ds/icons/central/IconBook';
import { IconBox } from '@/ds/icons/central/IconBox';
import { IconBrain } from '@/ds/icons/central/IconBrain';
import { IconBranch } from '@/ds/icons/central/IconBranch';
import { IconBug } from '@/ds/icons/central/IconBug';
import { IconBuildings } from '@/ds/icons/central/IconBuildings';
import { IconCalculator } from '@/ds/icons/central/IconCalculator';
import { IconCalendar1 } from '@/ds/icons/central/IconCalendar1';
import { IconCamera2 } from '@/ds/icons/central/IconCamera2';
import { IconChart3 } from '@/ds/icons/central/IconChart3';
import { IconChatBubble7 } from '@/ds/icons/central/IconChatBubble7';
import { IconChatBubbles } from '@/ds/icons/central/IconChatBubbles';
import { IconChecklist } from '@/ds/icons/central/IconChecklist';
import { IconChip } from '@/ds/icons/central/IconChip';
import { IconCircleCheck } from '@/ds/icons/central/IconCircleCheck';
import { IconCircleDashed } from '@/ds/icons/central/IconCircleDashed';
import { IconCircleX } from '@/ds/icons/central/IconCircleX';
import { IconClock } from '@/ds/icons/central/IconClock';
import { IconCloud } from '@/ds/icons/central/IconCloud';
import { IconCodeBrackets } from '@/ds/icons/central/IconCodeBrackets';
import { IconCodeTree } from '@/ds/icons/central/IconCodeTree';
import { IconCoins } from '@/ds/icons/central/IconCoins';
import { IconCompassRound } from '@/ds/icons/central/IconCompassRound';
import { IconComponents } from '@/ds/icons/central/IconComponents';
import { IconConsole } from '@/ds/icons/central/IconConsole';
import { IconCreditCard1 } from '@/ds/icons/central/IconCreditCard1';
import { IconDices } from '@/ds/icons/central/IconDices';
import { IconDollar } from '@/ds/icons/central/IconDollar';
import { IconEarth } from '@/ds/icons/central/IconEarth';
import { IconEmail2 } from '@/ds/icons/central/IconEmail2';
import { IconEmojiSmile } from '@/ds/icons/central/IconEmojiSmile';
import { IconEyeOpen } from '@/ds/icons/central/IconEyeOpen';
import { IconFileText } from '@/ds/icons/central/IconFileText';
import { IconFingerPrint1 } from '@/ds/icons/central/IconFingerPrint1';
import { IconFire2 } from '@/ds/icons/central/IconFire2';
import { IconFlag2 } from '@/ds/icons/central/IconFlag2';
import { IconFolder1 } from '@/ds/icons/central/IconFolder1';
import { IconFork } from '@/ds/icons/central/IconFork';
import { IconGanttChart } from '@/ds/icons/central/IconGanttChart';
import { IconGauge } from '@/ds/icons/central/IconGauge';
import { IconGift1 } from '@/ds/icons/central/IconGift1';
import { IconGlobe } from '@/ds/icons/central/IconGlobe';
import { IconGraduateCap } from '@/ds/icons/central/IconGraduateCap';
import { IconHammer } from '@/ds/icons/central/IconHammer';
import { IconHand5Finger } from '@/ds/icons/central/IconHand5Finger';
import { IconHashtag } from '@/ds/icons/central/IconHashtag';
import { IconHistory } from '@/ds/icons/central/IconHistory';
import { IconHome } from '@/ds/icons/central/IconHome';
import { IconHourglass } from '@/ds/icons/central/IconHourglass';
import { IconImages1 } from '@/ds/icons/central/IconImages1';
import { IconInboxEmpty } from '@/ds/icons/central/IconInboxEmpty';
import { IconInfinity } from '@/ds/icons/central/IconInfinity';
import { IconKanbanView } from '@/ds/icons/central/IconKanbanView';
import { IconKey2 } from '@/ds/icons/central/IconKey2';
import { IconKeyboard } from '@/ds/icons/central/IconKeyboard';
import { IconLab } from '@/ds/icons/central/IconLab';
import { IconLaw } from '@/ds/icons/central/IconLaw';
import { IconLayersThree } from '@/ds/icons/central/IconLayersThree';
import { IconLayoutDashboard } from '@/ds/icons/central/IconLayoutDashboard';
import { IconLibrary } from '@/ds/icons/central/IconLibrary';
import { IconLightBulbSimple } from '@/ds/icons/central/IconLightBulbSimple';
import { IconLineChart1 } from '@/ds/icons/central/IconLineChart1';
import { IconLock } from '@/ds/icons/central/IconLock';
import { IconMacbook } from '@/ds/icons/central/IconMacbook';
import { IconMagicWand } from '@/ds/icons/central/IconMagicWand';
import { IconMaintenance } from '@/ds/icons/central/IconMaintenance';
import { IconMap } from '@/ds/icons/central/IconMap';
import { IconMapPin } from '@/ds/icons/central/IconMapPin';
import { IconMicrophone } from '@/ds/icons/central/IconMicrophone';
import { IconMoon } from '@/ds/icons/central/IconMoon';
import { IconPackage } from '@/ds/icons/central/IconPackage';
import { IconPaperclip1 } from '@/ds/icons/central/IconPaperclip1';
import { IconPencil } from '@/ds/icons/central/IconPencil';
import { IconPersona } from '@/ds/icons/central/IconPersona';
import { IconPhone } from '@/ds/icons/central/IconPhone';
import { IconPin } from '@/ds/icons/central/IconPin';
import { IconPlugin1 } from '@/ds/icons/central/IconPlugin1';
import { IconPullRequest } from '@/ds/icons/central/IconPullRequest';
import { IconPuzzle } from '@/ds/icons/central/IconPuzzle';
import { IconRadar } from '@/ds/icons/central/IconRadar';
import { IconReceiptBill } from '@/ds/icons/central/IconReceiptBill';
import { IconRescueRing } from '@/ds/icons/central/IconRescueRing';
import { IconRobot } from '@/ds/icons/central/IconRobot';
import { IconRocket } from '@/ds/icons/central/IconRocket';
import { IconRuler } from '@/ds/icons/central/IconRuler';
import { IconScissors1 } from '@/ds/icons/central/IconScissors1';
import { IconScript } from '@/ds/icons/central/IconScript';
import { IconSend } from '@/ds/icons/central/IconSend';
import { IconServer } from '@/ds/icons/central/IconServer';
import { IconSettingsGear5 } from '@/ds/icons/central/IconSettingsGear5';
import { IconShield } from '@/ds/icons/central/IconShield';
import { IconSignalTower } from '@/ds/icons/central/IconSignalTower';
import { IconSiren } from '@/ds/icons/central/IconSiren';
import { IconSnowFlakes } from '@/ds/icons/central/IconSnowFlakes';
import { IconSparklesTwo } from '@/ds/icons/central/IconSparklesTwo';
import { IconStar } from '@/ds/icons/central/IconStar';
import { IconStopwatch } from '@/ds/icons/central/IconStopwatch';
import { IconStorage } from '@/ds/icons/central/IconStorage';
import { IconSun } from '@/ds/icons/central/IconSun';
import { IconTable } from '@/ds/icons/central/IconTable';
import { IconTag } from '@/ds/icons/central/IconTag';
import { IconTarget } from '@/ds/icons/central/IconTarget';
import { IconTicket } from '@/ds/icons/central/IconTicket';
import { IconTodos } from '@/ds/icons/central/IconTodos';
import { IconTrainFrontView } from '@/ds/icons/central/IconTrainFrontView';
import { IconTrophy } from '@/ds/icons/central/IconTrophy';
import { IconUser } from '@/ds/icons/central/IconUser';
import { IconUserDuo } from '@/ds/icons/central/IconUserDuo';
import { IconVideoClip } from '@/ds/icons/central/IconVideoClip';
import { IconWallet3 } from '@/ds/icons/central/IconWallet3';
import { IconWebhooks } from '@/ds/icons/central/IconWebhooks';
import { IconZap } from '@/ds/icons/central/IconZap';
import { CircleArrowIcon } from '@/ds/icons/CircleArrowIcon';
import { MergeRequestIcon } from '@/ds/icons/MergeRequestIcon';
import { ProgressHalfIcon, ProgressQuarterIcon } from '@/ds/icons/ProgressPieIcon';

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
  audio: { label: 'Audio', keywords: ['sound', 'wave', 'podcast', 'voice'], Glyph: IconAudio },
  basket: { label: 'Basket', keywords: ['shop', 'cart', 'order', 'buy'], Glyph: IconBasket1 },
  blocks: { label: 'Blocks', keywords: ['modules', 'build', 'parts', 'apps'], Glyph: IconBlocks },
  calculator: { label: 'Calculator', keywords: ['math', 'numbers', 'finance'], Glyph: IconCalculator },
  camera: { label: 'Camera', keywords: ['photo', 'picture', 'capture'], Glyph: IconCamera2 },
  'code-tree': { label: 'Code tree', keywords: ['files', 'structure', 'repo'], Glyph: IconCodeTree },
  components: { label: 'Components', keywords: ['design system', 'ui', 'parts'], Glyph: IconComponents },
  console: { label: 'Console', keywords: ['terminal', 'shell', 'cli', 'command'], Glyph: IconConsole },
  'credit-card': { label: 'Credit card', keywords: ['payment', 'billing', 'card'], Glyph: IconCreditCard1 },
  dashboard: { label: 'Dashboard', keywords: ['layout', 'overview', 'panels'], Glyph: IconLayoutDashboard },
  dice: { label: 'Dice', keywords: ['random', 'game', 'chance'], Glyph: IconDices },
  dollar: { label: 'Dollar', keywords: ['money', 'price', 'revenue', 'cost'], Glyph: IconDollar },
  earth: { label: 'Earth', keywords: ['world', 'planet', 'global'], Glyph: IconEarth },
  email: { label: 'Email', keywords: ['mail', 'message', 'inbox'], Glyph: IconEmail2 },
  eye: { label: 'Eye', keywords: ['view', 'watch', 'visibility', 'monitor'], Glyph: IconEyeOpen },
  file: { label: 'File', keywords: ['document', 'page', 'text'], Glyph: IconFileText },
  fingerprint: { label: 'Fingerprint', keywords: ['identity', 'auth', 'security'], Glyph: IconFingerPrint1 },
  fork: { label: 'Fork', keywords: ['git', 'branch', 'split'], Glyph: IconFork },
  gantt: { label: 'Gantt chart', keywords: ['timeline', 'roadmap', 'schedule', 'plan'], Glyph: IconGanttChart },
  gear: { label: 'Gear', keywords: ['settings', 'config', 'preferences'], Glyph: IconSettingsGear5 },
  hand: { label: 'Hand', keywords: ['stop', 'wave', 'hello', 'manual'], Glyph: IconHand5Finger },
  history: { label: 'History', keywords: ['past', 'log', 'time', 'undo'], Glyph: IconHistory },
  hourglass: { label: 'Hourglass', keywords: ['wait', 'time', 'pending'], Glyph: IconHourglass },
  images: { label: 'Images', keywords: ['photos', 'gallery', 'media'], Glyph: IconImages1 },
  infinity: { label: 'Infinity', keywords: ['loop', 'forever', 'endless'], Glyph: IconInfinity },
  keyboard: { label: 'Keyboard', keywords: ['type', 'input', 'shortcut'], Glyph: IconKeyboard },
  laptop: { label: 'Laptop', keywords: ['computer', 'device', 'macbook'], Glyph: IconMacbook },
  library: { label: 'Library', keywords: ['books', 'collection', 'knowledge'], Glyph: IconLibrary },
  'line-chart': { label: 'Line chart', keywords: ['trend', 'graph', 'metrics', 'analytics'], Glyph: IconLineChart1 },
  map: { label: 'Map', keywords: ['location', 'route', 'navigation'], Glyph: IconMap },
  microphone: { label: 'Microphone', keywords: ['voice', 'record', 'audio'], Glyph: IconMicrophone },
  moon: { label: 'Moon', keywords: ['night', 'dark', 'sleep'], Glyph: IconMoon },
  paperclip: { label: 'Paperclip', keywords: ['attachment', 'attach', 'file'], Glyph: IconPaperclip1 },
  pencil: { label: 'Pencil', keywords: ['edit', 'write', 'draft'], Glyph: IconPencil },
  persona: { label: 'Persona', keywords: ['profile', 'character', 'identity'], Glyph: IconPersona },
  phone: { label: 'Phone', keywords: ['call', 'mobile', 'contact'], Glyph: IconPhone },
  pin: { label: 'Pin', keywords: ['pinned', 'important', 'keep'], Glyph: IconPin },
  plugin: { label: 'Plugin', keywords: ['integration', 'extension', 'connect'], Glyph: IconPlugin1 },
  receipt: { label: 'Receipt', keywords: ['bill', 'invoice', 'expense'], Glyph: IconReceiptBill },
  lifebuoy: { label: 'Lifebuoy', keywords: ['support', 'help', 'rescue'], Glyph: IconRescueRing },
  ruler: { label: 'Ruler', keywords: ['measure', 'size', 'design'], Glyph: IconRuler },
  scissors: { label: 'Scissors', keywords: ['cut', 'trim', 'clip'], Glyph: IconScissors1 },
  send: { label: 'Send', keywords: ['share', 'submit', 'paper plane'], Glyph: IconSend },
  signal: { label: 'Signal', keywords: ['broadcast', 'antenna', 'network', 'tower'], Glyph: IconSignalTower },
  smile: { label: 'Smile', keywords: ['happy', 'emoji', 'feedback'], Glyph: IconEmojiSmile },
  snowflake: { label: 'Snowflake', keywords: ['cold', 'freeze', 'winter'], Glyph: IconSnowFlakes },
  stopwatch: { label: 'Stopwatch', keywords: ['timer', 'speed', 'latency'], Glyph: IconStopwatch },
  storage: { label: 'Storage', keywords: ['database', 'data', 'disk'], Glyph: IconStorage },
  sun: { label: 'Sun', keywords: ['day', 'light', 'weather'], Glyph: IconSun },
  table: { label: 'Table', keywords: ['grid', 'rows', 'spreadsheet', 'data'], Glyph: IconTable },
  tag: { label: 'Tag', keywords: ['label', 'category', 'price'], Glyph: IconTag },
  todos: { label: 'Todos', keywords: ['tasks', 'checklist', 'list'], Glyph: IconTodos },
  tools: { label: 'Tools', keywords: ['maintenance', 'wrench', 'fix', 'repair'], Glyph: IconMaintenance },
  train: { label: 'Train', keywords: ['release', 'transport', 'schedule'], Glyph: IconTrainFrontView },
  video: { label: 'Video', keywords: ['clip', 'movie', 'recording'], Glyph: IconVideoClip },
  burst: { label: 'Burst', keywords: ['triage', 'sort', 'rays', 'spark'], Glyph: BurstIcon },
  'circle-arrow': {
    label: 'Arrow in circle',
    keywords: ['intake', 'incoming', 'arrive', 'enter'],
    Glyph: CircleArrowIcon,
  },
  'circle-check': {
    label: 'Check in circle',
    keywords: ['done', 'complete', 'success', 'finished'],
    Glyph: IconCircleCheck,
  },
  'circle-dashed': {
    label: 'Dashed circle',
    keywords: ['waiting', 'idle', 'pending', 'empty'],
    Glyph: IconCircleDashed,
  },
  'circle-x': { label: 'X in circle', keywords: ['canceled', 'closed', 'failed', 'stop'], Glyph: IconCircleX },
  'merge-request': {
    label: 'Merge request',
    keywords: ['review', 'git', 'pull request', 'change'],
    Glyph: MergeRequestIcon,
  },
  'progress-half': {
    label: 'Half done',
    keywords: ['progress', 'working', 'building', 'pie'],
    Glyph: ProgressHalfIcon,
  },
  'progress-quarter': {
    label: 'Quarter done',
    keywords: ['progress', 'planning', 'started', 'pie'],
    Glyph: ProgressQuarterIcon,
  },
} satisfies Record<IconName, IconCatalogEntry>;
