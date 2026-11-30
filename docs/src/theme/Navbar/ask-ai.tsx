import type { DocsAgentPluginOptions } from '@mastra/docusaurus-plugin-docs-agent'
import type { KapaPluginOptions } from '@mastra/docusaurus-plugin-kapa'
import { Button } from '@site/src/components/ui/button'
import { usePluginData } from '@docusaurus/useGlobalData'
import { useDocsChat as useDocsAgentChat } from '@mastra/docusaurus-plugin-docs-agent/client'
import { useDocsChat as useKapaChat } from '@mastra/docusaurus-plugin-kapa/client'
import type { Ref } from 'react'

export function AskAI() {
  const kapaData = usePluginData('docusaurus-plugin-kapa', 'default', { failfast: false }) as
    | KapaPluginOptions
    | undefined
  const docsAgentData = usePluginData('docusaurus-plugin-docs-agent', 'default', { failfast: false }) as
    | DocsAgentPluginOptions
    | undefined
  // Each plugin keeps its own panel state, so both hooks run and the registered plugin's wins.
  const kapaChat = useKapaChat()
  const docsAgentChat = useDocsAgentChat()

  // Neither chat theme is registered (e.g. CI without credentials) — no chat to open.
  const chat = docsAgentData?.baseUrl ? docsAgentChat : kapaData?.integrationId ? kapaChat : undefined
  if (!chat) {
    return null
  }

  return (
    <Button
      ref={chat.triggerRef as Ref<HTMLButtonElement>}
      onClick={chat.toggle}
      size="sm"
      variant="outline"
      className="rounded-lg border-[0.5px] border-(--border) text-(--mastra-text-secondary) shadow-none hover:bg-(--mastra-surface-2) hover:text-(--mastra-text-primary) dark:bg-(--mastra-surface-4)"
    >
      <span className="text-sm">Ask AI</span>
    </Button>
  )
}
