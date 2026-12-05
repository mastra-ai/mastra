import { BOARD_LIST_GROUP_HEADER_SURFACE_CLASS } from './board-layout';
import type { BadgeVariant } from '@/ds/components/Badge';
import { BurstIcon } from '@/ds/icons/BurstIcon';
import { IconCircleCheck } from '@/ds/icons/central/IconCircleCheck';
import { IconCircleDashed } from '@/ds/icons/central/IconCircleDashed';
import { IconCircleX } from '@/ds/icons/central/IconCircleX';
import { CircleArrowIcon } from '@/ds/icons/CircleArrowIcon';
import { MergeRequestIcon } from '@/ds/icons/MergeRequestIcon';
import { ProgressHalfIcon, ProgressQuarterIcon } from '@/ds/icons/ProgressPieIcon';
import { cn } from '@/utils/cn';

/** How a phase behaves: waiting on someone, being worked, or finished. Mirrors `@mastra/factory/boards`. */
export type BoardPhaseKind = 'resting' | 'working' | 'terminal';

/** A board phase id. Built-in ids get their own art and colour; any other id is drawn by its kind. */
export type BoardStageId = string;

export interface BoardStage {
  id: BoardStageId;
  label: string;
}

const WORK_STAGES = ['intake', 'triage', 'planning', 'execute', 'review', 'pr-review', 'done', 'canceled'] as const;

type BuiltinStageId = (typeof WORK_STAGES)[number];

const STAGE_TONES = {
  intake: 'neutral',
  triage: 'orange',
  planning: 'cyan',
  execute: 'info',
  review: 'green',
  'pr-review': 'green',
  done: 'purple',
  canceled: 'destructive',
} as const satisfies Record<BuiltinStageId, BadgeVariant>;

export type StageTone = (typeof STAGE_TONES)[BuiltinStageId];

type BoardTone = StageTone | 'success';

function boardStage(stage: string): BuiltinStageId | undefined {
  return WORK_STAGES.find(builtin => builtin === stage);
}

// eslint-disable-next-line react-refresh/only-export-components -- helper intentionally co-located with the components that use it
export function stageTone(stage: string): StageTone {
  const builtin = boardStage(stage);
  return builtin ? STAGE_TONES[builtin] : 'neutral';
}

const PHASE_KIND_TONES: Record<BoardPhaseKind, BoardTone> = {
  resting: 'neutral',
  working: 'info',
  terminal: 'success',
};

const TONE_CLASSES: Record<BoardTone, { icon: string; tint: string; strongTint: string; gradientFrom: string }> = {
  neutral: {
    icon: 'text-muted-foreground',
    tint: 'bg-fill-subtle',
    strongTint: 'bg-fill-strong',
    gradientFrom: 'from-fill-subtle',
  },
  orange: {
    icon: 'text-(--orange-500) dark:text-(--orange-400)',
    tint: 'bg-badge-orange-subtle',
    strongTint: 'bg-badge-orange-strong',
    gradientFrom: 'from-badge-orange-subtle',
  },
  cyan: {
    icon: 'text-(--cyan-500) dark:text-(--cyan-400)',
    tint: 'bg-badge-cyan-subtle',
    strongTint: 'bg-badge-cyan-strong',
    gradientFrom: 'from-badge-cyan-subtle',
  },
  info: {
    icon: 'text-info-indicator',
    tint: 'bg-info-subtle',
    strongTint: 'bg-badge-blue-strong',
    gradientFrom: 'from-badge-blue-subtle',
  },
  green: {
    icon: 'text-badge-green-indicator',
    tint: 'bg-badge-green-subtle',
    strongTint: 'bg-badge-green-strong',
    gradientFrom: 'from-badge-green-subtle',
  },
  purple: {
    icon: 'text-badge-purple-indicator',
    tint: 'bg-badge-purple-subtle',
    strongTint: 'bg-badge-purple-strong',
    gradientFrom: 'from-badge-purple-subtle',
  },
  success: {
    icon: 'text-(--green-500) dark:text-(--green-400)',
    tint: 'bg-success-subtle',
    strongTint: 'bg-badge-green-strong',
    gradientFrom: 'from-badge-green-subtle',
  },
  destructive: {
    icon: 'text-destructive-indicator',
    tint: 'bg-destructive-subtle',
    strongTint: 'bg-badge-red-strong',
    gradientFrom: 'from-badge-red-subtle',
  },
};

// Custom boards pass `kind` and may reuse a built-in id with another meaning, so `kind` wins over the id.
function builtinStageFor(stage: string, kind?: BoardPhaseKind): BuiltinStageId | undefined {
  return kind ? undefined : boardStage(stage);
}

/** The `kind` to draw a phase with: built-in boards get each phase's own art, other boards are drawn by kind. */
// eslint-disable-next-line react-refresh/only-export-components -- helper intentionally co-located with the components that use it
export function phaseIconKind(boardId: string, kind: BoardPhaseKind): BoardPhaseKind | undefined {
  return boardId === 'work' || boardId === 'review' ? undefined : kind;
}

function stageToneFor(stage: string, kind?: BoardPhaseKind): BoardTone {
  const builtin = builtinStageFor(stage, kind);
  return builtin ? STAGE_TONES[builtin] : PHASE_KIND_TONES[kind ?? 'resting'];
}

function StageArt({ stage, kind, className }: { stage: string; kind?: BoardPhaseKind; className: string }) {
  const artClassName = cn('size-icon-sm shrink-0', className);
  const circleClassName = cn('size-icon-md shrink-0', className);
  switch (builtinStageFor(stage, kind) ?? kind ?? 'resting') {
    case 'intake':
      return <CircleArrowIcon className={artClassName} />;
    case 'triage':
      return <BurstIcon className={artClassName} />;
    case 'planning':
      return <ProgressQuarterIcon className={artClassName} />;
    case 'execute':
    case 'working':
      return <ProgressHalfIcon className={artClassName} />;
    case 'review':
    case 'pr-review':
      return <MergeRequestIcon className={artClassName} />;
    case 'done':
    case 'terminal':
      return <IconCircleCheck className={circleClassName} />;
    case 'canceled':
      return <IconCircleX className={circleClassName} />;
    case 'resting':
      return <IconCircleDashed className={circleClassName} />;
  }
}

// eslint-disable-next-line react-refresh/only-export-components -- helper intentionally co-located with the components that use it
export function stageTintClass(stage: string, kind?: BoardPhaseKind): string {
  return TONE_CLASSES[stageToneFor(stage, kind)].tint;
}

/** Lane headers fade a translucent status tint into a band: raised card in dark, a fill in light where card is white. */
// eslint-disable-next-line react-refresh/only-export-components -- helper intentionally co-located with the components that use it
export function stageHeaderTintClass(stage: string, kind?: BoardPhaseKind): string {
  return cn(
    BOARD_LIST_GROUP_HEADER_SURFACE_CLASS,
    'bg-linear-to-r to-transparent',
    TONE_CLASSES[stageToneFor(stage, kind)].gradientFrom,
  );
}

// eslint-disable-next-line react-refresh/only-export-components -- helper intentionally co-located with the components that use it
export function stageStrongTintClass(stage: string, kind?: BoardPhaseKind): string {
  return TONE_CLASSES[stageToneFor(stage, kind)].strongTint;
}

// eslint-disable-next-line react-refresh/only-export-components -- helper intentionally co-located with the components that use it
export function stageColorClass(stage: string, kind?: BoardPhaseKind): string {
  return TONE_CLASSES[stageToneFor(stage, kind)].icon;
}

export const unfocusedStageClass = 'opacity-30';

export function BoardStageIcon({
  stage,
  kind,
  decorative = false,
}: {
  stage: string;
  kind?: BoardPhaseKind;
  /** Beside text that already names the phase, the icon adds nothing to the accessible name. */
  decorative?: boolean;
}) {
  const icon = <StageArt stage={stage} kind={kind} className={TONE_CLASSES[stageToneFor(stage, kind)].icon} />;
  if (decorative || !kind) return icon;
  return (
    <span role="img" aria-label={`${kind} phase`} className="inline-flex shrink-0">
      {icon}
    </span>
  );
}
