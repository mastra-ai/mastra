import { Badge } from '@mastra/playground-ui/components/Badge';
import { Code } from '@mastra/playground-ui/components/Code';
import { ScrollArea } from '@mastra/playground-ui/components/ScrollArea';
import { Txt } from '@mastra/playground-ui/components/Txt';

interface CodeDisplayProps {
  content: string;
  height?: string;
  isDraft?: boolean;
  className?: string;
}

export function CodeDisplay({ content, height = '150px', isDraft = false, className = '' }: CodeDisplayProps) {
  return (
    <div className={`rounded-md border ${className}`} style={{ height }}>
      <ScrollArea className="h-full">
        <div className="p-2">
          <Code size="meta" overflow="wrap" code={content} />
          {isDraft && (
            <div className="mt-1.5">
              <Badge variant="warning" size="sm">
                Draft: save changes to apply
              </Badge>
            </div>
          )}
        </div>
      </ScrollArea>
    </div>
  );
}
