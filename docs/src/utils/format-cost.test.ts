import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import ProviderModelsTable from '../components/ProviderModelsTable'
import { formatCost } from './format-cost'

const providersDir = join(__dirname, '../content/en/models/providers')

describe('formatCost', () => {
  it.each([
    [null, '—'],
    [undefined, '—'],
    [0, 'Free'],
    [14, '$14'],
    [180, '$180'],
    [1, '$1'],
    [1.2, '$1.20'],
    [1.75, '$1.75'],
    [3.5, '$3.50'],
    [1.49, '$1.49'],
    [1.5, '$1.50'],
    [0.5, '$0.50'],
    [0.121, '$0.121'],
    [0.62854, '$0.62854'],
    [0.0023, '$0.0023'],
    [0.995, '$0.995'],
    [4.14893617, '$4.14893617'],
    [177.744, '$177.744'],
    [1e-11, '$0.00000000001'],
    [1.00000000001, '$1.00000000001'],
  ])('formats %s as %s', (cost, expected) => {
    expect(formatCost(cost)).toBe(expected)
  })

  it('keeps the exact published rate for every provider page', () => {
    const rates = new Set<number>()
    for (const file of readdirSync(providersDir)) {
      const source = readFileSync(join(providersDir, file), 'utf8')
      for (const match of source.matchAll(/"(?:input|output)Cost": (-?[\d.]+(?:[eE][+-]?\d+)?)/g)) {
        rates.add(Number(match[1]))
      }
    }

    expect(rates.size).toBeGreaterThan(100)
    for (const rate of rates) {
      if (rate === 0) continue
      expect(Number(formatCost(rate).slice(1)), `rate ${rate}`).toBe(rate)
    }
  })
})

describe('ProviderModelsTable cost columns', () => {
  it('renders fractional input and output rates without rounding', () => {
    const html = renderToStaticMarkup(
      createElement(ProviderModelsTable, {
        models: [
          {
            model: 'openai/gpt-5.2',
            imageInput: true,
            objectGeneration: true,
            toolUsage: true,
            toolStreaming: true,
            inputCost: 1.75,
            outputCost: 14,
          },
          {
            model: 'kunavo/claude-haiku-4-5',
            imageInput: true,
            objectGeneration: true,
            toolUsage: true,
            toolStreaming: true,
            inputCost: 1.2,
            outputCost: 3.5,
          },
        ],
      }),
    )

    const costCells = [...html.matchAll(/<td>(\$[^<]*)<\/td>/g)].map(match => match[1])
    expect(costCells).toEqual(['$1.75', '$14', '$1.20', '$3.50'])
  })
})
