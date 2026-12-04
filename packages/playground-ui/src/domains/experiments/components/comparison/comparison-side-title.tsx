'use client';

import type { DatasetExperiment } from '@mastra/client-js';
import { useState } from 'react';
import { RenameExperimentDialog } from '../rename-experiment-dialog';
import type { RenameExperimentPatch } from '../rename-experiment-dialog';
import type { ComparisonRole } from '@/domains/experiments/components/comparison/build-comparison-rows';
import { sideVariant } from '@/domains/experiments/components/comparison/constants';
import { Badge } from '@/ds/components/Badge';
import { Button } from '@/ds/components/Button';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { getShortId } from '@/ds/components/Text';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { IconChainLink3 } from '@/ds/icons/central/IconChainLink3';
import { IconChevronDownMedium } from '@/ds/icons/central/IconChevronDownMedium';
import { IconPencil } from '@/ds/icons/central/IconPencil';
import { IconStar } from '@/ds/icons/central/IconStar';
import { focusRing } from '@/ds/primitives/transitions';
import { useLinkComponent } from '@/lib/framework';
import { cn } from '@/utils/cn';

export interface ComparisonSideTitleProps {
  role: ComparisonRole;
  /** Column badge, e.g. `Baseline` or `Contender 2`. */
  label: string;
  experiment?: DatasetExperiment;
  /** Makes this contender the baseline. Omitted on the baseline itself. */
  onSetBaseline?: () => void;
  /** When provided, the menu offers to rename the experiment. */
  onRename?: (patch: RenameExperimentPatch) => Promise<void>;
}

/** Title of one comparison side: a menu to view or rename the experiment, and its Baseline/Contender badge. */

export function ComparisonSideTitle({ role, label, experiment, onSetBaseline, onRename }: ComparisonSideTitleProps) {
  const { Link, paths } = useLinkComponent();
  const [renameOpen, setRenameOpen] = useState(false);
  const shortId = experiment ? (getShortId(experiment.id) ?? experiment.id) : null;

  return (
    <div className="flex min-w-0 items-center gap-2">
      {experiment && (
        <DropdownMenu>
          <DropdownMenu.Trigger
            render={
              <Button iconEnd={<IconChevronDownMedium />} size="sm" className="max-w-full min-w-0">
                <span className="min-w-0 truncate">{experiment.name || shortId}</span>
              </Button>
            }
          />
          <DropdownMenu.Content align="start" className="min-w-48">
            <DropdownMenu.Item render={<Link href={paths.experimentLink(experiment.id)} />}>
              <IconChainLink3 /> View experiment
            </DropdownMenu.Item>
            {onRename && (
              <DropdownMenu.Item onSelect={() => setRenameOpen(true)}>
                <IconPencil /> Rename experiment
              </DropdownMenu.Item>
            )}
          </DropdownMenu.Content>
        </DropdownMenu>
      )}
      {/* Mounted on demand so the form state is seeded from the experiment each time it opens. */}
      {experiment && onRename && renameOpen && (
        <RenameExperimentDialog experiment={experiment} open onOpenChange={setRenameOpen} onRename={onRename} />
      )}
      <div className="ml-auto shrink-0">
        {onSetBaseline ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label="Set as baseline"
                  onClick={onSetBaseline}
                  className={cn('cursor-pointer rounded-[7px] hover:brightness-110', focusRing)}
                />
              }
            >
              <Badge variant={sideVariant[role]} size="md" icon={<IconStar />}>
                {label}
              </Badge>
            </TooltipTrigger>
            <TooltipContent>Set as baseline</TooltipContent>
          </Tooltip>
        ) : (
          <Badge
            variant={sideVariant[role]}
            size="md"
            icon={role === 'baseline' ? <IconStar className="fill-current" /> : <IconStar />}
          >
            {label}
          </Badge>
        )}
      </div>
    </div>
  );
}
