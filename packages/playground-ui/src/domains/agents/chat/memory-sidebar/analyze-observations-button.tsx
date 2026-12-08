import { Button } from '@/ds/components/Button';
import { IconBrain } from '@/ds/icons/central/IconBrain';

/** Opens, or closes, the detailed analysis of the thread's observations. */
export function AnalyzeObservationsButton({ onClick }: { onClick: () => void }) {
  return (
    <Button size="sm" className="w-full" onClick={onClick} icon={<IconBrain />}>
      Analyze observations
    </Button>
  );
}
