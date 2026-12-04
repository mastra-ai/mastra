import type { InstalledBoardInfo, IntakeRouteInfo } from '@mastra/client-js';
import { useBoardNavigation } from './board-navigation';
import { Muted } from './phase-walkthrough';
import { RuleRow } from './rule-row';
import { focusRing } from '@/ds/primitives/transitions';
import { cn } from '@/utils/cn';

/** Rules listed in the card before the rest are left to the board's settings. */
const SHOWN_RULES = 3;

/** The live rules moving cards into a phase, the first few listed and the rest left to the board's settings. */
export function PhaseArrivalRulesRoot({
  boardId,
  phaseId,
  label,
  arriving,
  boards,
}: {
  boardId: string;
  phaseId: string;
  label: string;
  /** The rules moving cards into the phase (`phaseArrivals`). */
  arriving: readonly IntakeRouteInfo[];
  /** The catalog's boards, naming the board each rule starts from. */
  boards: readonly InstalledBoardInfo[];
}) {
  const { LinkComponent: Link, boardConfigHref } = useBoardNavigation();
  if (arriving.length === 0) return <Muted>No rule moves cards here</Muted>;
  return (
    <>
      <ul aria-label={`Rules that move cards into ${label}`} className="mt-0.5 flex flex-col gap-1">
        {arriving.slice(0, SHOWN_RULES).map(rule => (
          <RuleRow key={rule.id} rule={rule} boardId={boardId} boards={boards} />
        ))}
      </ul>
      {arriving.length > SHOWN_RULES && (
        <Link
          href={boardConfigHref(boardId, phaseId)}
          className={cn(focusRing, 'w-fit rounded-sm text-caption text-muted-foreground hover:text-foreground')}
        >
          {arriving.length - SHOWN_RULES} more
        </Link>
      )}
    </>
  );
}
