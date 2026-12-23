import { Badge } from '@mastra/playground-ui/components/Badge';
import { Code } from '@mastra/playground-ui/components/Code';
import { ScrollArea } from '@mastra/playground-ui/components/ScrollArea';
import { focusRingInset } from '@mastra/playground-ui/primitives/transitions';

interface CodeDisplayProps {
  content: string;
  height?: string;
  isCopied?: boolean;
  isDraft?: boolean;
  onCopy?: () => void;
  className?: string;
}

export function CodeDisplay({
  content,
  height = '150px',
  isCopied = false,
  isDraft = false,
  onCopy,
  className = '',
}: CodeDisplayProps) {
  return (
    <div className={`rounded-md border ${className}`} style={{ height }}>
      <ScrollArea className="h-full">
        <div className={`group relative p-2 ${onCopy ? 'cursor-pointer hover:bg-fill-subtle' : ''}`}>
          {onCopy && (
            <button
              type="button"
              onClick={onCopy}
              aria-label="Copy code"
              className={`absolute inset-0 z-10 rounded-md ${focusRingInset}`}
            />
          )}
          <Code size="meta" overflow="wrap" className="pointer-events-none" code={content} />
          {isDraft && (
            <div className="mt-1.5">
              <Badge variant="warning" size="sm">
                Draft: save changes to apply
              </Badge>
            </div>
          )}
          {isCopied && (
            <Badge variant="success" size="sm" className="pointer-events-none absolute top-2 right-2 z-20">
              Copied!
            </Badge>
          )}
          {onCopy && !isCopied && (
            <span className="pointer-events-none absolute top-2 right-2 z-20 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
              <Badge size="sm">Click to copy</Badge>
            </span>
          )}
        </div>
      </ScrollArea>
    </div>
  );
}
