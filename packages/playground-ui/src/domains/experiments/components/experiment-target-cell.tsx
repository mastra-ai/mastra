import type { DatasetExperiment } from '@mastra/client-js';
import type { TargetRegistries } from '@/domains/experiments/utils/target-name';
import { resolveTargetName, TARGET_ICON, TARGET_LABEL } from '@/domains/experiments/utils/target-name';

export function ExperimentTargetCell({
  experiment,
  targetRegistries,
}: {
  experiment: DatasetExperiment;
  targetRegistries: TargetRegistries;
}) {
  const name = resolveTargetName(experiment, targetRegistries);
  const targetType = experiment.targetId ? (experiment.targetType ?? undefined) : undefined;
  const TargetIcon = targetType ? TARGET_ICON[targetType] : undefined;

  return (
    <span className="flex min-w-0 items-center gap-1.5 [&_svg]:size-icon-sm [&_svg]:shrink-0">
      {targetType && TargetIcon && (
        <span className="flex text-muted-foreground" role="img" aria-label={TARGET_LABEL[targetType]}>
          <TargetIcon />
        </span>
      )}
      <span className={targetType ? 'truncate' : 'truncate text-subtle-foreground'}>{name}</span>
    </span>
  );
}
