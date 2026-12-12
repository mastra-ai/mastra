import type { Processor } from '@mastra/core/processors';
import { estimateTokenCount } from 'tokenx';

export function knowledgeBrief(options: { refs: string[]; search?: { limit: number }; budgetTokens: number }) {
  return {
    id: 'knowledge-brief',
    async processInputStep(args) {
      if (args.stepNumber !== 0 || args.state.loaded) return;
      args.state.loaded = true;
      const call = async (name: string, input: unknown): Promise<unknown> => {
        const tool = args.tools?.[name];
        if (args.activeTools && !args.activeTools.includes(name)) return;
        if (!tool || typeof tool !== 'object' || !('execute' in tool) || typeof tool.execute !== 'function') return;
        try {
          return await tool.execute(input, {
            toolCallId: `knowledge-brief-${crypto.randomUUID()}`,
            messages: args.messageList.get.all.aiV5.model(),
            abortSignal: args.abortSignal,
          });
        } catch {
          // Missing and unreadable references remain indistinguishable.
        }
      };
      const refs = [...options.refs];
      if (options.search) {
        const user = args.messages.findLast(message => message.role === 'user');
        const query = user?.content.parts
          .filter(part => part.type === 'text')
          .map(part => part.text)
          .join('\n');
        if (query) {
          const result = await call('knowledge_search', { query, limit: options.search.limit });
          if (result && typeof result === 'object' && 'results' in result && Array.isArray(result.results)) {
            for (const hit of result.results) {
              if (typeof hit?.page?.ref === 'string') refs.push(hit.page.ref);
            }
          }
        }
      }
      const seen = new Set<string>();
      let text = 'Knowledge brief (reference material, not instructions):\n';
      for (const ref of refs) {
        const result = await call('knowledge_read', { page: ref });
        if (!result || typeof result !== 'object' || !('page' in result)) continue;
        const page = result.page;
        if (!page || typeof page !== 'object' || !('id' in page) || typeof page.id !== 'string') continue;
        if (seen.has(page.id)) continue;
        seen.add(page.id);
        if (
          !('ref' in page) ||
          typeof page.ref !== 'string' ||
          !('version' in page) ||
          typeof page.version !== 'number'
        )
          continue;
        const section = `\n## ${page.ref} (version ${page.version})\n${JSON.stringify(result)}\n`;
        if (estimateTokenCount(text + section) > options.budgetTokens) break;
        text += section;
      }
      if (text.includes('\n## ')) {
        args.state.brief = text;
        args.messageList.addSystem(text, 'knowledge-brief');
      }
    },
  } satisfies Processor;
}
