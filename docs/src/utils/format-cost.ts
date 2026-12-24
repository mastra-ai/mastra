const fractionalCost = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 100,
  useGrouping: false,
})

/**
 * Formats a USD per-million-token rate for display, keeping the published precision.
 * Whole dollar amounts render without decimals; fractional amounts show at least two.
 */
export function formatCost(cost: number | null | undefined): string {
  if (cost === null || cost === undefined) return '—'
  if (cost === 0) return 'Free'
  if (Number.isInteger(cost)) return `$${cost}`
  return `$${fractionalCost.format(cost)}`
}
