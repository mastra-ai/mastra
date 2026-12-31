import type { ReactNode } from 'react';
import type { SpanTab } from '../../types';
import { IconChatBubble7Plus } from '@/ds/icons/central/IconChatBubble7Plus';
import { IconCircleInfo } from '@/ds/icons/central/IconCircleInfo';
import { IconFileArrowRightIn } from '@/ds/icons/central/IconFileArrowRightIn';
import { IconFileArrowRightOut } from '@/ds/icons/central/IconFileArrowRightOut';

/** Each span tab's label and icon. */
export const SPAN_TAB_LABELS: Record<SpanTab, { name: string; icon: ReactNode }> = {
  details: { name: 'Details', icon: <IconCircleInfo /> },
  input: { name: 'Input', icon: <IconFileArrowRightIn /> },
  output: { name: 'Output', icon: <IconFileArrowRightOut /> },
  feedback: { name: 'Feedback', icon: <IconChatBubble7Plus /> },
};
