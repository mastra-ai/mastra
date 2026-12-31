import {
  compressionRatio,
  extractedValueEntries,
  formatExtractedValue,
  formatTokens,
} from './observation-marker-format';
import { ObservationRenderer } from './observation-renderer';
import { ActivityItem } from '@/ds/components/ai/activity';
import { Code } from '@/ds/components/Code';
import { MarkdownRenderer } from '@/ds/components/MarkdownRenderer';
import { Metadata } from '@/ds/components/Metadata';
import { Txt } from '@/ds/components/Txt';
import { IconChatBubble7Plus } from '@/ds/icons/central/IconChatBubble7Plus';
import { IconCodeBrackets } from '@/ds/icons/central/IconCodeBrackets';
import { IconScript } from '@/ds/icons/central/IconScript';
import { IconTodos } from '@/ds/icons/central/IconTodos';
import { formatDuration } from '@/utils/duration';

export interface ObservationStatsProps {
  inputTokens?: number;
  outputTokens?: number;
  durationMs?: number;
}

export const ObservationStats = ({ inputTokens, outputTokens, durationMs }: ObservationStatsProps) => {
  const ratio = compressionRatio(inputTokens, outputTokens);
  const stats = [
    inputTokens ? `Input: ${formatTokens(inputTokens)}` : undefined,
    outputTokens ? `Output: ${formatTokens(outputTokens)}` : undefined,
    ratio && ratio > 1 ? `Compression: ${ratio}x` : undefined,
    durationMs ? `Duration: ${formatDuration(durationMs)}` : undefined,
  ].filter(Boolean);

  if (stats.length === 0) return null;

  return (
    <Txt as="p" variant="meta" tone="muted" numeric>
      <Metadata>
        {stats.map(stat => (
          <Metadata.Item key={stat}>{stat}</Metadata.Item>
        ))}
      </Metadata>
    </Txt>
  );
};

export interface ObservationSectionsProps {
  observations?: string;
  isReflection: boolean;
  maxHeight: string;
  currentTask?: string;
  suggestedResponse?: string;
}

export const ObservationSections = ({
  observations,
  isReflection,
  maxHeight,
  currentTask,
  suggestedResponse,
}: ObservationSectionsProps) => {
  const hasSideSections = Boolean(currentTask || suggestedResponse);
  const observationsLabel = isReflection ? 'Reflections' : 'Observations';

  return (
    <>
      {observations &&
        (hasSideSections ? (
          <ActivityItem icon={<IconScript />} label={observationsLabel} aria-label={observationsLabel} defaultOpen>
            <ObservationRenderer observations={observations} maxHeight={maxHeight} />
          </ActivityItem>
        ) : (
          <ObservationRenderer observations={observations} maxHeight={maxHeight} />
        ))}
      {currentTask && (
        <ActivityItem icon={<IconTodos />} label="Current task" aria-label="Current task">
          <MarkdownRenderer size="caption">{currentTask}</MarkdownRenderer>
        </ActivityItem>
      )}
      {suggestedResponse && (
        <ActivityItem icon={<IconChatBubble7Plus />} label="Suggested response" aria-label="Suggested response">
          <MarkdownRenderer size="caption" tone="muted">
            {suggestedResponse}
          </MarkdownRenderer>
        </ActivityItem>
      )}
    </>
  );
};

export interface ExtractionsProps {
  extractedValues?: Record<string, unknown>;
  extractionFailures?: Array<{ slug: string; error: string }>;
}

export const Extractions = ({ extractedValues, extractionFailures = [] }: ExtractionsProps) => {
  const entries = extractedValueEntries(extractedValues);
  if (entries.length === 0 && extractionFailures.length === 0) return null;

  const detail = [
    `${entries.length} extracted`,
    extractionFailures.length > 0 ? `${extractionFailures.length} failed` : undefined,
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <ActivityItem icon={<IconCodeBrackets />} label="Extractions" detail={detail} aria-label="Extractions">
      {entries.map(([slug, value]) => (
        <div key={slug} className="rounded-md border border-border bg-fill-subtle p-2">
          <Txt as="p" variant="eyebrow" tone="muted">
            {slug}
          </Txt>
          {typeof value === 'object' && value !== null ? (
            <Code
              size="caption"
              tone="muted"
              overflow="wrap"
              className="mt-1 max-h-40"
              code={formatExtractedValue(value)}
            />
          ) : (
            <div className="mt-1">
              <MarkdownRenderer size="caption" tone="muted">
                {formatExtractedValue(value)}
              </MarkdownRenderer>
            </div>
          )}
        </div>
      ))}
      {extractionFailures.map(failure => (
        <div
          key={failure.slug}
          className="rounded-md border border-destructive-edge bg-destructive-subtle p-2 text-destructive-subtle-foreground"
        >
          <Txt as="p" variant="eyebrow">
            {failure.slug}
          </Txt>
          <Txt as="p" variant="caption" className="mt-1">
            {failure.error}
          </Txt>
        </div>
      ))}
    </ActivityItem>
  );
};
