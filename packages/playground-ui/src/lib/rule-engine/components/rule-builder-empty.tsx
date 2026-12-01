import type * as React from 'react';

import { Button } from '@/ds/components/Button';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import { SettingsContainer } from '@/ds/new/settings/settings-container';
import { SettingsEmptyRow } from '@/ds/new/settings/settings-list';

/** No conditions yet: one row saying so, with the action that adds the first rule. */
export function RuleBuilderEmpty({ history, onAdd }: { history?: React.ReactNode; onAdd: () => void }) {
  return (
    <SettingsContainer>
      <SettingsEmptyRow
        action={
          <>
            {history}
            <Button type="button" data-rule-action="add-first" size="sm" icon={<IconPlusMedium />} onClick={onAdd}>
              Add rule
            </Button>
          </>
        }
      >
        No conditions
      </SettingsEmptyRow>
    </SettingsContainer>
  );
}
