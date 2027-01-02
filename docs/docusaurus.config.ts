import 'dotenv/config'
import prismMastraDark from './src/theme/prism-mastra-dark.js'
import prismMastraLight from './src/theme/prism-mastra-light.js'
import remarkModelTokens from './src/plugins/remark-model-tokens'
import remarkSetupPrompt from './src/plugins/remark-setup-prompt'
import type { Config } from '@docusaurus/types'
import type { Options as PresetOptions, ThemeConfig } from '@docusaurus/preset-classic'
import type { AlgoliaPluginOptions } from '@mastra/docusaurus-plugin-algolia'
import type { KapaPluginOptions } from '@mastra/docusaurus-plugin-kapa'
import type * as OpenApiPlugin from 'docusaurus-plugin-openapi-docs'
import * as GATEWAY_API from './scripts/gateway-api/constants'
import { createGatewayApiPageMD } from './scripts/gateway-api/markdown'
import { normalizeSiteSectionRoot, SITE_SECTION_ROOTS } from './src/utils/canonical-url'

const NPM2YARN_CONFIG = { sync: true, converters: ['pnpm', 'yarn', 'bun'] }
const SHARED_REMARK_PLUGINS = [
  remarkModelTokens,
  [require('@docusaurus/remark-plugin-npm2yarn'), NPM2YARN_CONFIG],
] as const
const ADMONITIONS_CONFIG = {
  keywords: ['note', 'tip', 'info', 'warning', 'danger', 'beta', 'alpha'],
}

// Search and "Ask AI" silently disappear when their credentials are missing at
// build time, and the build still succeeds. Fail production deploys instead so
// a dropped env var (e.g. filtered out by turbo) can't ship unnoticed.
// CI, preview and local builds may legitimately run without these secrets.
const REQUIRED_PRODUCTION_ENV = ['ALGOLIA_APP_ID', 'ALGOLIA_SEARCH_API_KEY', 'KAPA_INTEGRATION_ID', 'KAPA_GROUP_ID']
if (process.env.VERCEL_ENV === 'production') {
  const missing = REQUIRED_PRODUCTION_ENV.filter(name => !process.env[name])
  if (missing.length > 0) {
    throw new Error(
      `Production docs build is missing required env vars: ${missing.join(', ')}. ` +
        'Set them in Vercel and make sure they are listed in docs/turbo.json.',
    )
  }
}

// The Kapa "Ask AI" chat requires an integrationId at build time. Only
// register the theme when both credentials are available — e.g. locally and
// in production — so CI and preview builds without the secrets still succeed.
// When the theme is absent, the doc layout falls back to the classic theme and
// `KapaChatProvider` in Root.tsx renders its children unchanged.
const KAPA_INTEGRATION_ID = process.env.KAPA_INTEGRATION_ID
const KAPA_GROUP_ID = process.env.KAPA_GROUP_ID
const kapaThemes: Config['themes'] =
  KAPA_INTEGRATION_ID && KAPA_GROUP_ID
    ? [
        [
          '@mastra/docusaurus-plugin-kapa',
          {
            integrationId: KAPA_INTEGRATION_ID,
            groupId: KAPA_GROUP_ID,
          } satisfies KapaPluginOptions,
        ],
      ]
    : []

const config: Config = {
  title: 'Mastra Docs',
  tagline: 'The TypeScript Agent Framework',
  favicon: '/img/favicon.ico',
  url: 'https://mastra.ai',
  baseUrl: '/',
  // hint: do NOT set trailingSlash to any value to avoid rendering issues on vercel
  // see: https://github.com/slorber/trailing-slash-guide
  // trailingSlash: false,
  onBrokenLinks: 'throw',
  markdown: {
    mermaid: true,
    // Show `draft: true` pages on Vercel preview deploys so they can be reviewed.
    // Production and local builds keep the default Docusaurus draft behavior.
    parseFrontMatter: async params => {
      const result = await params.defaultParseFrontMatter(params)
      if (process.env.VERCEL_ENV === 'preview' && result.frontMatter.draft === true) {
        result.frontMatter.draft = false
      }
      return result
    },
    hooks: {
      onBrokenMarkdownLinks: 'warn',
    },
  },
  future: {
    v4: {
      // TODO: Turn this to true and fix everything
      useCssCascadeLayers: false,
      removeLegacyPostBuildHeadAttribute: true,
    },
    faster: {
      swcJsLoader: true,
      swcJsMinimizer: true,
      swcHtmlMinimizer: true,
      lightningCssMinimizer: true,
      mdxCrossCompilerCache: true,
      rspackBundler: true,
      // CI builds start without a cache, so writing one only costs memory:
      // about 1 GB at the end of bundling.
      rspackPersistentCache: !process.env.CI,
      ssgWorkerThreads: true,
      gitEagerVcs: true,
    },
    // No page shows git last-update dates, so skip reading git history. With
    // `faster`, Docusaurus otherwise runs a full-history `git log` at build
    // time, which stalls in blob-less CI clones while git fetches old files.
    experimental_vcs: false,
  },
  // Custom fields for HubSpot and Analytics
  customFields: {
    hsPortalId: process.env.HS_PORTAL_ID,
    hsFormGuid: process.env.HS_FORM_GUID,
    // Analytics
    gaId: process.env.GA_ID,
    posthogApiKey: process.env.POSTHOG_API_KEY,
    posthogHost: process.env.POSTHOG_HOST,
  },
  plugins: [
    [require.resolve('./src/plugins/tailwind/tailwind-plugin'), {}],
    [
      '@docusaurus/plugin-vercel-analytics',
      {
        debug: false,
        mode: 'auto',
      },
    ],
    [
      // Only adds the `gen-api-docs` CLI, which scripts/gateway-api/generate.ts runs.
      'docusaurus-plugin-openapi-docs',
      {
        id: 'openapi',
        docsPluginId: 'classic',
        config: {
          [GATEWAY_API.PLUGIN_ID]: {
            specPath: GATEWAY_API.SPEC_OUTPUT,
            outputDir: GATEWAY_API.PAGES_DIR,
            template: 'scripts/gateway-api/template.mustache',
            markdownGenerators: { createApiPageMD: createGatewayApiPageMD },
            showInfoPage: false,
          },
        },
      } satisfies OpenApiPlugin.Options,
    ],
    [
      '@docusaurus/plugin-content-docs',
      {
        id: 'integrations',
        path: 'src/content/en/integrations',
        routeBasePath: SITE_SECTION_ROOTS.integrations.slice(1),
        sidebarPath: './src/content/en/integrations/sidebars.js',
        editUrl: 'https://github.com/mastra-ai/mastra/tree/main/docs',
        admonitions: ADMONITIONS_CONFIG,
        remarkPlugins: [...SHARED_REMARK_PLUGINS, remarkSetupPrompt],
      },
    ],
    [
      '@docusaurus/plugin-content-docs',
      {
        id: 'models',
        path: 'src/content/en/models',
        routeBasePath: SITE_SECTION_ROOTS.models.slice(1),
        sidebarPath: './src/content/en/models/sidebars.js',
        editUrl: 'https://github.com/mastra-ai/mastra/tree/main/docs',
        admonitions: ADMONITIONS_CONFIG,
        remarkPlugins: [...SHARED_REMARK_PLUGINS],
      },
    ],
    [
      '@docusaurus/plugin-content-docs',
      {
        id: 'reference',
        path: 'src/content/en/reference',
        routeBasePath: SITE_SECTION_ROOTS.reference.slice(1),
        sidebarPath: './src/content/en/reference/sidebars.js',
        editUrl: 'https://github.com/mastra-ai/mastra/tree/main/docs',
        admonitions: ADMONITIONS_CONFIG,
        remarkPlugins: [...SHARED_REMARK_PLUGINS],
      },
    ],
    [
      require.resolve('./src/plugins/docusaurus-plugin-llms-txt'),
      {
        siteUrl: 'https://mastra.ai',
        siteTitle: 'Mastra',
        excludeRoutes: ['/404'],
      },
    ],
    [
      '@mastra/docusaurus-plugin-algolia',
      {
        indexName: 'docs_main',
        hitsPerPage: 20,
        algoliaAppId: process.env.ALGOLIA_APP_ID!,
        algoliaSearchApiKey: process.env.ALGOLIA_SEARCH_API_KEY!,
        suggestedLinks: [
          {
            label: 'Quickstart',
            description: 'Get up and running with Mastra',
            link: SITE_SECTION_ROOTS.docs,
          },
          { label: 'Studio', description: 'Test your agents, workflows, and tools', link: '/docs/studio/overview' },
          {
            label: 'Agents',
            description: 'Use LLMs and tools to solve open-ended tasks',
            link: '/docs/agents/overview',
          },
          { label: 'Memory', description: 'Manage agent context across conversations', link: '/docs/memory/overview' },
          {
            label: 'Workflows',
            description: 'Define and manage complex sequences of tasks',
            link: '/docs/workflows/overview',
          },
          {
            label: 'Streaming',
            description: 'Streaming for real-time agent interactions',
            link: '/docs/streaming/overview',
          },
          { label: 'MCP', description: 'Connect agents to external tools and resources', link: '/docs/mcp/overview' },
          { label: 'Evals', description: 'Evaluate agent performance', link: '/docs/evals/overview' },
          {
            label: 'Observability',
            description: 'Monitor and log agent activity',
            link: '/docs/observability/overview',
          },
          {
            label: 'Deployment',
            description: 'Deploy your agents, workflows, and tools',
            link: '/docs/deployment/overview',
          },
        ],
      } satisfies AlgoliaPluginOptions,
    ],
  ],
  themes: ['@docusaurus/theme-mermaid', 'docusaurus-theme-openapi-docs', ...kapaThemes],
  presets: [
    [
      'classic',
      {
        docs: {
          path: 'src/content/en/docs',
          routeBasePath: SITE_SECTION_ROOTS.docs.slice(1),
          sidebarPath: './src/content/en/docs/sidebars.js',
          // Please change this to your repo.
          // Remove this to remove the "edit this page" links.
          editUrl: 'https://github.com/mastra-ai/mastra/tree/main/docs',
          admonitions: ADMONITIONS_CONFIG,
          remarkPlugins: [...SHARED_REMARK_PLUGINS],
        },
        blog: false,
        theme: {
          customCss: './custom.css',
        },
        sitemap: {
          lastmod: 'date',
          changefreq: 'weekly',
          priority: 0.5,
          ignorePatterns: ['/tags/**'],
          filename: 'sitemap.xml',
          createSitemapItems: async params => {
            const items = await params.defaultCreateSitemapItems(params)

            return items.map(item => ({ ...item, url: normalizeSiteSectionRoot(item.url) }))
          },
        } satisfies PresetOptions['sitemap'],
      },
    ],
  ],
  themeConfig: {
    image: 'img/og-image.png',
    colorMode: {
      respectPrefersColorScheme: true,
    },
    prism: {
      // @ts-expect-error: FIXME
      theme: prismMastraLight,
      // @ts-expect-error: FIXME
      darkTheme: prismMastraDark,
      additionalLanguages: ['diff', 'bash'],
    },
    mermaid: {
      theme: { light: 'base', dark: 'base' },
    },
    footer: {
      links: [
        {
          title: 'Product',
          items: [
            { label: 'Framework', href: 'https://mastra.ai/ai-agent-framework' },
            { label: 'Observability', href: 'https://mastra.ai/platform-observability' },
            { label: 'Studio', href: 'https://mastra.ai/studio' },
            { label: 'Factory', href: 'https://mastra.ai/factory' },
            { label: 'Agent Builder', href: 'https://mastra.ai/agent-builder' },
          ],
        },
        {
          title: 'Documentation',
          items: [
            { label: 'Mastra', to: '/docs' },
            { label: 'Factory', href: 'https://factory.mastra.ai' },
            { label: 'Mastra Code', href: 'https://code.mastra.ai' },
            { label: 'Agent Builder', href: 'https://agent-builder.mastra.ai' },
          ],
        },
        {
          title: 'Resources',
          items: [
            { label: 'Blog', href: 'https://mastra.ai/blog' },
            { label: 'Changelog', href: 'https://github.com/mastra-ai/mastra/releases' },
            { label: 'Research', href: 'https://mastra.ai/research' },
            { label: 'Podcast · Agent Hour', href: 'https://mastra.ai/podcasts' },
            { label: 'License', to: '/docs/license' },
          ],
        },
        {
          title: 'Company',
          items: [
            { label: 'About', href: 'https://mastra.ai/about' },
            { label: 'Customers', href: 'https://mastra.ai/customers' },
            { label: 'Careers', href: 'https://mastra.ai/careers' },
            { label: 'Newsletter', href: 'https://mastra.ai/newsletter' },
          ],
        },
        {
          title: 'Connect',
          items: [
            { label: 'Contact Us', href: 'https://mastra.ai/contact' },
            { label: 'GitHub', href: 'https://github.com/mastra-ai/mastra' },
            { label: 'Discord', href: 'https://discord.gg/mastra-ai' },
            { label: 'YouTube', href: 'https://www.youtube.com/@mastra-ai' },
            { label: 'X (Twitter)', href: 'https://x.com/@mastra' },
          ],
        },
      ],
    },
  } satisfies ThemeConfig,
}

export default config
