export type { LogLevel, LogRecord } from '@mastra/react/hooks/logs';
import type { LogLevel as RecordLogLevel } from '@mastra/react/hooks/logs';
import type { ReactNode } from 'react';
import type { LogStreamIcon } from '@/ds/components/LogStream';

export interface LogViewLine {
  logId?: string | null;
  message: string;
  timestamp?: Date | string;
  level?: RecordLogLevel;
  icon?: LogStreamIcon;
  /** Rendered in place of `message`, for lines that need more than text, such as a badge. `message` stays the line's text. */
  content?: ReactNode;
  data?: Record<string, unknown> | null;
}
