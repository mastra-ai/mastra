'use client';

import { Button } from '@/ds/components/Button';
import { IconLab } from '@/ds/icons/central/IconLab';
import { useLinkComponent } from '@/lib/framework';

/** Links to the experiment that produced the result. */
export function ExperimentResultPanelExperimentLink({ href }: { href: string }) {
  const { Link } = useLinkComponent();
  return (
    <Button
      size="icon-sm"
      variant="ghost"
      render={<Link href={href} />}
      tooltip="See experiment"
      aria-label="See experiment"
    >
      <IconLab />
    </Button>
  );
}
