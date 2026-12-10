import { CodeBlock } from '@/ds/components/CodeBlock/code-block';
import type { CodeBlockProps } from '@/ds/components/CodeBlock/code-block';

export function WorkspaceFileCode(props: CodeBlockProps) {
  return <CodeBlock {...props} overflow="scroll" flush />;
}
