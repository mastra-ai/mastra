import React from 'react'
import { MODEL_PROVIDERS, type ModelProvider } from '@site/src/plugins/remark-model-tokens/models'

export default function ProviderIcon({ provider, size = 16 }: { provider: ModelProvider; size?: number }) {
  const info = MODEL_PROVIDERS[provider]

  return (
    <img
      src={info.icon.src}
      alt=""
      aria-hidden="true"
      width={size}
      height={size}
      className={info.darkInvert ? 'dark:invert' : undefined}
      style={{ display: 'block', objectFit: 'contain' }}
    />
  )
}
