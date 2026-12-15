import { ACCOUNT_SWITCH_PART_TYPE, accountSwitchNoticeText, parseAccountSwitchPart } from '@mastra/core/llm/reasoning';
import type { DataPart } from '@mastra/react/ui';
import { ModelFallbackPart } from './ModelFallbackActivity';
import { ActivityItem } from '@/ds/components/ai/activity';
import { IconArrowsRepeatRightLeft } from '@/ds/icons/central/IconArrowsRepeatRightLeft';

export function RoutingSwitchPart({ part }: { part: DataPart }) {
  const accountSwitch = part.type === ACCOUNT_SWITCH_PART_TYPE ? parseAccountSwitchPart(part.data) : null;
  if (!accountSwitch) return <ModelFallbackPart part={part} />;
  const label = accountSwitchNoticeText(accountSwitch);
  return (
    <ActivityItem
      appearance="inline"
      icon={<IconArrowsRepeatRightLeft aria-hidden />}
      label={label}
      aria-label={label}
    />
  );
}
