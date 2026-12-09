import { useDoc } from '@docusaurus/plugin-content-docs/client'
import useDocusaurusContext from '@docusaurus/useDocusaurusContext'
import { CopyPrompt } from '@site/src/components/copy-prompt'
import { buildSetupPrompt } from './build-setup-prompt'
import { connectMode, familyFor, integrationDirectory, productName, shouldRender } from './families'

export function SetupPrompt() {
  const { metadata, frontMatter, toc } = useDoc()
  const { siteConfig } = useDocusaurusContext()

  const permalink = metadata.permalink.replace(/\/$/, '')
  const setupPrompt = 'setup_prompt' in frontMatter ? frontMatter.setup_prompt : undefined
  const mode = connectMode(
    toc.filter(item => item.level === 2).map(item => item.id),
    setupPrompt,
  )
  const family = familyFor(permalink, mode)

  if (!family || !shouldRender({ setupPrompt, family })) {
    return null
  }

  const product = productName(frontMatter.title ?? metadata.title)
  const slug = permalink.split('/').pop()
  const paragraphs = buildSetupPrompt({
    product,
    mdUrl: `${siteConfig.url}${permalink}.md`,
    family,
    connect: mode,
  })

  return (
    <CopyPrompt
      identifier={`integration-${integrationDirectory(permalink)}-${slug}`}
      description={`Set up ${product} with your coding agent`}
    >
      {paragraphs.map(paragraph => (
        <p key={paragraph}>{paragraph}</p>
      ))}
    </CopyPrompt>
  )
}
